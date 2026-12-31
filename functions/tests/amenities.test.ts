// Booking modes (blocks, free hours, full day) against an in-memory table (no network). Run: npm run test:amenities
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SNSClient } from "@aws-sdk/client-sns";
import { handler } from "../amenities-resolver/handler.ts";
import { deadline, validClabe } from "../amenities-resolver/payments.ts";

process.env.NOTIFICATION_TOPIC_ARN = "t";
let pushes: any[] = [], uploaded = new Set<string>();
(SNSClient.prototype as any).send = async (c: any) => { pushes.push(JSON.parse(c.input.Message)); return {}; };
(S3Client.prototype as any).send = async (c: any) => { if (!uploaded.has(c.input.Key)) throw new Error("404"); return { ContentLength: 1000 }; };

const db = new Map<string, any>();
const at = (k: any) => `${k.PK}|${k.SK}`;
const cancelled = () => Object.assign(new Error("tx"), { name: "TransactionCanceledException" });
(DynamoDBDocumentClient.prototype as any).send = async (cmd: any) => {
  const i = cmd.input, kind = cmd.constructor.name;
  if (kind === "GetCommand") return { Item: structuredClone(db.get(at(i.Key))) };
  if (kind === "PutCommand") { db.set(at(i.Item), structuredClone(i.Item)); return {}; }
  if (kind === "ScanCommand") return { Items: [...db.values()].filter((x) => x.entityType === "RESERVATION" && ["PENDING", "IN_REVIEW"].includes(x.payment?.status)).map((x) => structuredClone(x)) };
  if (kind === "QueryCommand") {
    const v = i.ExpressionAttributeValues, all = [...db.values()];
    if (v[":from"]) return { Items: all.filter((x) => x.gsi2pk === v[":pk"] && x.gsi2sk >= v[":from"] && x.gsi2sk <= v[":to"]) };
    if (v[":pk"].startsWith("RES#")) return { Items: all.filter((x) => x.gsi1pk === v[":pk"] && x.gsi1sk.startsWith(v[":sk"])).map((x) => structuredClone(x)) };
    return { Items: all.filter((x) => x.PK === v[":pk"] && x.SK.startsWith(v[":sk"])) };
  }
  if (kind === "UpdateCommand") {
    if (!/payment\./.test(i.UpdateExpression)) return {}; // usage counters
    const it = structuredClone(db.get(at(i.Key))), n = i.ExpressionAttributeNames, v = i.ExpressionAttributeValues;
    const from = Object.keys(v).filter((k) => k.startsWith(":from")).map((k) => v[k]);
    if (!from.includes(it?.payment?.status) || (/payBy > :now/.test(i.ConditionExpression) && !(it.payment.payBy > v[":now"]))) throw Object.assign(new Error("c"), { name: "ConditionalCheckFailedException" });
    const [set, remove = ""] = i.UpdateExpression.replace("SET ", "").split(" REMOVE ");
    for (const m of set.matchAll(/payment\.(#\w+) = (:\w+)/g)) it.payment[n[m[1]]] = v[m[2]];
    for (const m of remove.matchAll(/payment\.(#\w+)/g)) delete it.payment[n[m[1]]];
    db.set(at(i.Key), it);
    return { Attributes: structuredClone(it) };
  }
  if (kind === "TransactWriteCommand") {
    const after = new Map(db);
    for (const { Update: u, Put: p, Delete: d } of i.TransactItems) {
      if (p) { if (after.has(at(p.Item))) throw cancelled(); after.set(at(p.Item), structuredClone(p.Item)); }
      if (d) { const p = after.get(at(d.Key))?.payment, v = d.ExpressionAttributeValues; if (d.ConditionExpression && !(p?.status === v[":pending"] && p.payBy <= v[":now"])) throw cancelled(); after.delete(at(d.Key)); }
      if (u) {
        const it = after.get(at(u.Key)), v = u.ExpressionAttributeValues, n = it?.count;
        if (v[":cap"] != null) { if (n != null && !(n < v[":cap"])) throw cancelled(); after.set(at(u.Key), { ...u.Key, ...it, count: (n ?? 0) + 1 }); }
        else { if (!(n > 0)) throw cancelled(); after.set(at(u.Key), { ...it, count: n - 1 }); }
      }
    }
    db.clear(); for (const [k, v] of after) db.set(k, v);
    return {};
  }
  throw new Error(kind);
};

const ymd = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date(Date.now() + n * 864e5));
const D = ymd(3);
const call = (field: string, args: any, res = "R1"): Promise<any> =>
  (handler as any)({ info: { fieldName: field }, arguments: args, request: { headers: {} }, identity: { sub: res, groups: ["residentes"], claims: { "custom:buildingId": "B", "custom:residentId": res } } });
const admin = (field: string, args: any): Promise<any> =>
  (handler as any)({ info: { fieldName: field }, arguments: args, request: { headers: {} }, identity: { sub: "adm", groups: ["superadmins", "admins"], claims: {} } });
const amenity = (o: any) => db.set("BLDG#B|AMEN#a", { PK: "BLDG#B", SK: "AMEN#a", entityType: "AMENITY", id: "a", buildingId: "B", name: "Alberca", capacity: 1, slotMinutes: 60, openTime: "08:00", closeTime: "20:00", days: [0, 1, 2, 3, 4, 5, 6], status: "ACTIVE", ...o });
const slots = (date = D) => call("getAmenityAvailability", { buildingId: "B", amenityId: "a", date });
const book = (o: any, res?: string) => call("createReservation", { input: { buildingId: "B", amenityId: "a", residentId: "x", date: D, ...o } }, res);
const free = async (t: string) => (await slots()).find((s: any) => s.startTime === t)?.available;

beforeEach(() => {
  db.clear(); pushes = []; uploaded = new Set();
  db.set("BLDG#B|META", { PK: "BLDG#B", SK: "META" });
  for (const r of ["R1", "R2", "R3"]) db.set(`BLDG#B|RES#${r}`, { PK: "BLDG#B", SK: `RES#${r}`, id: r, fullName: r });
});

test("blocks keep working as before, for amenities without a mode", async () => {
  amenity({ slotMinutes: 180, openTime: "12:00", closeTime: "21:00" });
  assert.deepEqual((await slots()).map((s: any) => s.startTime), ["12:00", "15:00", "18:00"]);
  const r = await book({ startTime: "15:00" });
  assert.equal(r.endTime, "18:00"); assert.equal(r.fullDay, false);
  await assert.rejects(book({ startTime: "15:00" }), /Ya tienes una reserva/);
  await assert.rejects(book({ startTime: "15:00" }, "R2"), /ya está reservado/);
  await assert.rejects(book({ startTime: "16:00" }, "R2"), /Horario inválido/);
  await call("cancelReservation", { buildingId: "B", reservationId: r.id });
  await book({ startTime: "15:00" }, "R2");
});
test("free hours: any start and end in half hours, overlaps count against the capacity", async () => {
  amenity({ bookingMode: "FREE", capacity: 2 });
  assert.equal((await slots()).length, 24);
  const r = await book({ startTime: "10:30", endTime: "13:00" });
  assert.equal(r.endTime, "13:00");
  await book({ startTime: "12:00", endTime: "14:00" }, "R2");
  assert.equal(await free("10:30"), 1); assert.equal(await free("12:30"), 0); assert.equal(await free("13:00"), 1); assert.equal(await free("14:00"), 2);
  await assert.rejects(book({ startTime: "09:00", endTime: "12:30" }, "R3"), /ya está lleno/);
  await book({ startTime: "09:00", endTime: "12:00" }, "R3"); // ends right when it fills up
  await call("cancelReservation", { buildingId: "B", reservationId: r.id });
  assert.equal(await free("12:30"), 1); assert.equal(await free("10:30"), 1);
  await book({ startTime: "08:00", endTime: "09:00" }, "R3");
});
test("free hours: the whole opening time, no maximum", async () => {
  amenity({ bookingMode: "FREE" });
  assert.equal((await book({ startTime: "08:00", endTime: "20:00" })).endTime, "20:00");
  assert.ok((await slots()).every((s: any) => s.available === 0));
});
test("free hours: bad ranges are refused; without an end it is one step", async () => {
  amenity({ bookingMode: "FREE" });
  for (const o of [{ startTime: "10:10", endTime: "11:00" }, { startTime: "10:00", endTime: "10:00" }, { startTime: "11:00", endTime: "10:00" }, { startTime: "07:00", endTime: "09:00" }, { startTime: "19:00", endTime: "21:00" }, { startTime: "x", endTime: "y" }])
    await assert.rejects(book(o), /Horario inválido/, JSON.stringify(o));
  assert.equal((await book({ startTime: "10:00" })).endTime, "10:30");
});
test("free hours that don't end on the half hour close at closing time", async () => {
  amenity({ bookingMode: "FREE", closeTime: "19:45" });
  assert.equal((await slots()).at(-1).endTime, "19:45");
  assert.equal((await book({ startTime: "19:00", endTime: "19:45" })).endTime, "19:45");
});
test("full day: one booking, whatever the capacity and the hours sent", async () => {
  amenity({ bookingMode: "FULL_DAY", capacity: 50, openTime: "10:00", closeTime: "22:00" });
  assert.deepEqual((await slots()).map((s: any) => [s.startTime, s.endTime, s.available]), [["10:00", "22:00", 1]]);
  const r = await book({ startTime: "15:00" });
  assert.deepEqual([r.startTime, r.endTime, r.fullDay], ["10:00", "22:00", true]);
  assert.equal((await slots())[0].available, 0);
  await assert.rejects(book({ startTime: "10:00" }, "R2"), /ya está reservado/);
  await call("cancelReservation", { buildingId: "B", reservationId: r.id });
  await book({ startTime: "10:00" }, "R2");
});
test("changing the mode respects the bookings already made", async () => {
  amenity({ slotMinutes: 240, openTime: "10:00", closeTime: "22:00" });
  const r = await book({ startTime: "18:00" });
  delete db.get(`BLDG#B|${[...db.keys()].find((k) => k.includes("RESV#"))!.split("|")[1]}`)?.cells; // made before the modes existed
  amenity({ bookingMode: "FULL_DAY", openTime: "10:00", closeTime: "22:00" });
  assert.equal((await slots())[0].available, 0);
  await assert.rejects(book({ startTime: "10:00" }, "R2"), /ya está reservado/);
  amenity({ bookingMode: "FREE", openTime: "10:00", closeTime: "22:00" });
  await assert.rejects(book({ startTime: "20:00", endTime: "21:00" }, "R2"), /ya está reservado/);
  await book({ startTime: "16:00", endTime: "18:00" }, "R2");
  await call("cancelReservation", { buildingId: "B", reservationId: r.id });
  await book({ startTime: "20:00", endTime: "21:00" }, "R3");
});
test("two people at once: only one gets it", async () => {
  amenity({ bookingMode: "FREE" });
  const r = await Promise.allSettled([book({ startTime: "10:00", endTime: "12:00" }), book({ startTime: "11:30", endTime: "13:00" }, "R2")]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
});
test("the administrator chooses the mode; bad ones are refused", async () => {
  const base = { buildingId: "B", name: "Salón", capacity: 1, slotMinutes: 60, openTime: "10:00", closeTime: "22:00", days: [6] };
  const a = await admin("createAmenity", { input: { ...base, bookingMode: "FULL_DAY" } });
  assert.equal(a.bookingMode, "FULL_DAY");
  assert.equal((await admin("createAmenity", { input: base })).bookingMode, "BLOCKS");
  assert.equal((await admin("updateAmenity", { input: { buildingId: "B", id: a.id, bookingMode: "FREE" } })).bookingMode, "FREE");
  assert.equal((await admin("updateAmenity", { input: { buildingId: "B", id: a.id, name: "Salón 2" } })).bookingMode, "FREE");
  await assert.rejects(admin("updateAmenity", { input: { buildingId: "B", id: a.id, bookingMode: "X" } }), /forma de reserva/);
  await assert.rejects(admin("createAmenity", { input: { ...base, slotMinutes: 900 } }), /no cabe/);
});

test("individual: no overlap of any kind, for anybody; back to back is fine", async () => {
  amenity({ bookingMode: "FREE" });
  await book({ startTime: "13:30", endTime: "16:30" });
  for (const [startTime, endTime] of [["13:30", "16:30"], ["12:00", "14:00"], ["16:00", "18:00"], ["14:00", "15:00"], ["10:00", "20:00"]]) {
    await assert.rejects(book({ startTime, endTime }, "R2"), /ya está reservado/);
    await assert.rejects(book({ startTime, endTime }), /Ya tienes una reserva/);
  }
  await book({ startTime: "16:30", endTime: "18:00" });
  await book({ startTime: "12:00", endTime: "13:30" }, "R2");
});
test("shared: several residents fit, the same one never twice at once", async () => {
  amenity({ capacity: 3 });
  await book({ startTime: "10:00" });
  await assert.rejects(book({ startTime: "10:00" }), /Ya tienes una reserva/);
  await book({ startTime: "10:00" }, "R2");
  assert.equal(await free("10:00"), 1);
});

// ─── amenities that cost ───────────────────────────────────────────────────
const PAY = { requiresPayment: true, price: 1500, payBank: "Banco Demo", payAccount: "032180000118359719", payHolder: "Condominio Tres Lagos", payPhone: "5512345678", bookingMode: "FULL_DAY", name: "Salón de fiestas" };
const stored = () => [...db.values()].find((x) => x.entityType === "RESERVATION");
const late = () => { const r = stored(); r.payment.payBy = new Date(Date.now() - 1000).toISOString(); };
const mine = async (res = "R1") => (await call("listMyReservations", { residentId: res }, res)).items;
const send = async (id: string, res = "R1") => {
  const u = await call("getReservationReceiptUploadUrl", { reservationId: id, fileExtension: "jpg" }, res);
  uploaded.add(u.uploadKey);
  return call("sendReservationReceipt", { reservationId: id, uploadKey: u.uploadKey }, res);
};
const WHY = "La captura está cortada y no se lee el monto";
const review = (id: string, approve: boolean, reason?: string, detail = WHY) => admin("reviewReservationPayment", { input: { buildingId: "B", reservationId: id, approve, reason, detail } });

test("paid: the booking comes with what to copy, and one day to pay", async () => {
  amenity(PAY); db.get("BLDG#B|RES#R1").unitNumber = "101";
  const { payment: p } = await book({ startTime: "08:00" });
  assert.deepEqual([p.status, p.amount, p.account, p.bankName, p.holder, p.concept], ["PENDING", 1500, PAY.payAccount, "Banco Demo", "Condominio Tres Lagos", "Salon de fiestas 101"]);
  assert.ok(Math.abs(Date.parse(p.payBy) - Date.now() - 864e5) < 5000);
  assert.equal((await slots())[0].available, 0);
  amenity({ ...PAY, price: 9999 });
  assert.equal((await mine())[0].payment.amount, 1500); // agreed when booking
});
test("paid: residents see the price, not the account, until they book", async () => {
  amenity(PAY);
  const [a] = (await call("listAmenities", { buildingId: "B" })).items;
  assert.equal(a.price, 1500); assert.equal(a.payAccount, undefined);
  assert.equal((await admin("listAmenities", { buildingId: "B" })).items[0].payAccount, PAY.payAccount);
});
test("paid: nobody pays in time → the space is free again", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  late();
  assert.equal((await mine()).length, 0);
  assert.equal(stored(), undefined);
  assert.equal((await slots())[0].available, 1);
  await assert.rejects(call("getReservationReceiptUploadUrl", { reservationId: r.id, fileExtension: "jpg" }), /se liberó/);
  await book({ startTime: "08:00" }, "R2"); late();
  await book({ startTime: "08:00" }, "R3"); // straight away, without looking first
  assert.equal(stored().residentId, "R3");
});
test("paid: with the receipt sent it holds past the deadline until it is reviewed", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  const sent = await send(r.id);
  assert.equal(sent.payment.status, "IN_REVIEW"); assert.match(sent.payment.receiptUrl, /^https/);
  late();
  assert.equal((await slots())[0].available, 0);
  assert.equal((await review(r.id, true)).payment.status, "PAID");
  assert.equal((await slots())[0].available, 0);
  assert.equal(pushes.at(-1).result, "APPROVED");
  await assert.rejects(review(r.id, false, "x"), /ya se había revisado/);
  await assert.rejects(send(r.id), /ya está pagada/);
});
test("paid: a rejected receipt needs reason and explanation, and gives 12 more hours", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  await assert.rejects(review(r.id, false, "Monto"), /ya se había revisado/); // nothing to reject yet
  await send(r.id); late();
  await assert.rejects(review(r.id, false, " "), /motivo/);
  await assert.rejects(review(r.id, false, "El monto no corresponde", "mal"), /más detalle/);
  const { payment: p } = await review(r.id, false, "El monto no corresponde");
  assert.deepEqual([p.status, p.note, p.receiptUrl, p.phone], ["PENDING", "El monto no corresponde", null, "5512345678"]);
  assert.deepEqual([p.attempts[0].result, p.attempts[0].reason, p.attempts[0].detail], ["REJECTED", "El monto no corresponde", WHY]);
  assert.match(p.attempts[0].receiptUrl, /^https/);
  assert.ok(Math.abs(Date.parse(p.payBy) - Date.now() - 12 * 36e5) < 5000);
  assert.deepEqual([pushes.at(-1).result, pushes.at(-1).reason], ["REJECTED", "El monto no corresponde"]);
  assert.equal((await slots())[0].available, 0); // still held
  const again = await send(r.id);
  assert.equal(again.payment.note, undefined); assert.equal(again.payment.attempts.length, 1);
  assert.deepEqual((await review(r.id, true)).payment.attempts.map((x: any) => x.result), ["REJECTED", "APPROVED"]);
});
const SWEEP = () => (handler as any)({ source: "aws.events", "detail-type": "Scheduled Event" });
const payments = async (res = "R1") => call("myReservationPayments", {}, res);
test("paid: the history stays after the booking is released or cancelled", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  await send(r.id); await review(r.id, false, "La imagen no es el comprobante"); late();
  await SWEEP();
  assert.equal(pushes.at(-1).result, "EXPIRED");
  assert.equal((await slots())[0].available, 1); assert.equal((await mine()).length, 0);
  const [h] = await payments();
  assert.deepEqual([h.id, h.payment.closed, h.payment.attempts[0].detail], [r.id, "EXPIRED", WHY]);
  const q = await book({ startTime: "08:00" }); await send(q.id);
  await call("cancelReservation", { buildingId: "B", reservationId: q.id });
  assert.deepEqual((await payments()).map((x: any) => x.payment.closed).sort(), ["CANCELLED", "EXPIRED"]);
  assert.equal((await payments("R2")).length, 0);
  await call("cancelReservation", { buildingId: "B", reservationId: (await book({ startTime: "08:00" })).id }); // never paid: no history
  assert.equal((await payments()).length, 2);
});
test("paid: nobody reviews it in time → approved by itself, with notice", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  const s1 = await send(r.id);
  assert.ok(Math.abs(Date.parse(s1.payment.reviewBy) - Date.now() - 864e5) < 5000);
  await SWEEP();
  assert.equal(stored().payment.status, "IN_REVIEW"); // still in time
  stored().payment.reviewBy = new Date(Date.now() - 1000).toISOString();
  await SWEEP(); await SWEEP();
  assert.equal(pushes.filter((x) => x.result === "APPROVED").length, 1);
  const [x] = await mine();
  assert.deepEqual([x.payment.status, x.payment.attempts[0].auto], ["PAID", true]);
  await assert.rejects(review(r.id, false, "El monto no corresponde"), /ya se había revisado/);
});
test("paid: cash at the office, approved without a receipt", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  assert.equal((await review(r.id, true)).payment.status, "PAID");
});
test("paid: only its resident pays, only administrators review, guards see no bank details", async () => {
  amenity(PAY);
  const r = await book({ startTime: "08:00" });
  await assert.rejects(send(r.id, "R2"), /no es tuya/);
  await assert.rejects(call("sendReservationReceipt", { reservationId: r.id, uploadKey: "receipt/B/R2/otra.jpg" }), /No reconocemos/);
  await assert.rejects(call("sendReservationReceipt", { reservationId: r.id, uploadKey: `receipt/B/R1/amenity-${r.id}-nada.jpg` }), /No encontramos/);
  await assert.rejects(call("reviewReservationPayment", { input: { buildingId: "B", reservationId: r.id, approve: true } }));
  const g = await (handler as any)({ info: { fieldName: "listReservations" }, arguments: { buildingId: "B", fromDate: D, toDate: D }, request: { headers: {} }, identity: { sub: "g", groups: ["guardias"], claims: { "custom:buildingId": "B" } } });
  assert.deepEqual(g.items[0].payment, { status: "PENDING", amount: 1500 });
});
test("paid: the deadline never goes past the start", () => {
  const now = Date.parse("2027-01-10T16:00:00Z"); // 10:00 in Mexico City
  const by = (date: string, startTime: string) => deadline({ date, startTime }, now);
  assert.equal(by("2027-01-15", "10:00"), "2027-01-11T16:00:00.000Z");
  assert.equal(by("2027-01-10", "18:00"), "2027-01-11T00:00:00.000Z");
  assert.equal(by("2027-01-10", "08:00"), "2027-01-10T17:00:00.000Z"); // whole day already open: one hour
});
test("paid: the administrator can't leave it half filled or mistype the account", async () => {
  assert.ok(validClabe("032180000118359719")); assert.ok(!validClabe("032180000118359718"));
  const base = { buildingId: "B", capacity: 1, slotMinutes: 60, openTime: "10:00", closeTime: "22:00", days: [6], ...PAY };
  for (const [o, re] of [[{ price: 0 }, /cuánto/], [{ payAccount: "" }, /cuenta/], [{ payAccount: "032180000118359718" }, /CLABE/], [{ payHolder: "" }, /nombre de quién/], [{ payBank: null }, /banco/], [{ payPhone: "55" }, /teléfono/]] as const)
    await assert.rejects(admin("createAmenity", { input: { ...base, ...o } }), re);
  const a = await admin("createAmenity", { input: { ...base, payAccount: "0321 8000 0118 3597 19" } });
  assert.equal(a.payAccount, PAY.payAccount);
  const off = await admin("updateAmenity", { input: { buildingId: "B", id: a.id, requiresPayment: false } });
  assert.deepEqual([off.requiresPayment, off.payAccount], [false, PAY.payAccount]);
  amenity({});
  assert.equal((await book({ startTime: "08:00" })).payment, null);
});
