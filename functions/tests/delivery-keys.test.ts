// Carrier key flow against an in-memory table (no network). Run: npm run test:delivery-keys
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SNSClient } from "@aws-sdk/client-sns";
import { handler } from "../packages-resolver/handler.ts";
import { cleanSecret, endOfDay } from "../packages-resolver/delivery-keys.ts";

const db = new Map<string, any>();
let pushes: any[] = [];
const at = (k: any) => `${k.PK}|${k.SK}`;
const denied = () => Object.assign(new Error("cond"), { name: "ConditionalCheckFailedException" });

(DynamoDBDocumentClient.prototype as any).send = async (cmd: any) => {
  const i = cmd.input, kind = cmd.constructor.name;
  if (kind === "PutCommand") return void db.set(at(i.Item), structuredClone(i.Item)) ?? {};
  if (kind === "GetCommand") return { Item: structuredClone(db.get(at(i.Key))) };
  if (kind === "QueryCommand") {
    const v = i.ExpressionAttributeValues;
    return { Items: [...db.values()].filter((x) => x.PK === v[":pk"] && x.SK.startsWith(v[":sk"])).map((x) => structuredClone(x)) };
  }
  const it = db.get(at(i.Key)), v = i.ExpressionAttributeValues ?? {};
  if (kind === "DeleteCommand") {
    if (i.ConditionExpression && (!it?.requestedBy || ["READY", "USED"].includes(it.status))) throw denied();
    db.delete(at(i.Key));
    return {};
  }
  if (kind === "UpdateCommand") {
    if (!it || (/<> :used/.test(i.ConditionExpression) && it.status === "USED")) throw denied();
    if (v[":g"]) it.seenBy = [...(it.seenBy ?? []), ...v[":g"]];
    if (v[":s"] ?? v[":at"]) it.status = v[":s"] ?? v[":used"];
    if (v[":n"]) it.residentName = v[":n"];
    if (v[":exp"]) it.expiresAt = v[":exp"];
    if (v[":at"]) it.usedAt = v[":at"];
    if (/REMOVE secret/.test(i.UpdateExpression)) delete it.secret;
    if (v[":k"]) it.secret = v[":k"];
    return { Attributes: structuredClone(it) };
  }
  throw new Error(kind);
};
(SNSClient.prototype as any).send = async (c: any) => { pushes.push(JSON.parse(c.input.Message)); return {}; };

const call = (field: string, args: any, who: any): Promise<any> =>
  (handler as any)({ info: { fieldName: field }, arguments: args, identity: who, request: { headers: who.staff ? { "x-staff-name": encodeURIComponent(who.staff) } : {} } });
const res = (id: string, b = "B") => ({ sub: id, groups: ["residentes"], claims: { "custom:buildingId": b, "custom:residentId": id } });
const guard = (staff = "Juan", b = "B") => ({ sub: "g", groups: ["guardias"], claims: { "custom:buildingId": b }, staff });
const ask = (g = guard(), more = {}) => call("requestDeliveryKey", { buildingId: "B", unitId: "U1", carrier: "Amazon", ...more }, g);
const stored = () => [...db.values()].filter((x) => x.entityType === "DELIVERY_KEY");

beforeEach(() => {
  db.clear();
  pushes = [];
  process.env.NOTIFICATION_TOPIC_ARN = "t";
  const r = (id: string, unitId: string, pushToken?: string, b = "B") =>
    db.set(`BLDG#${b}|RES#${id}`, { PK: `BLDG#${b}`, SK: `RES#${id}`, id, buildingId: b, unitId, fullName: `Nombre ${id}`, pushToken });
  r("ana", "U1", "tok"); r("leo", "U1", "tok2"); r("eva", "U2"); r("zoe", "U1", "tok", "OTRO");
  for (const b of ["B", "OTRO"]) db.set(`BLDG#${b}|META`, { PK: `BLDG#${b}`, SK: "META", id: b, status: "ACTIVE" });
});

test("a key left ahead is ready for the guard, who is written down, without a push", async () => {
  const saved = await call("saveDeliveryKey", { carrier: "Amazon", key: " 482 913 " }, res("ana"));
  assert.equal(saved.status, "READY");
  const [k] = await ask(guard("Juan"), { carrier: "AMAZON" });
  assert.equal(k.key, "482 913");
  await ask(guard("Juan")); await ask(guard("Rosa"));
  const [mine] = await call("myDeliveryKeys", {}, res("leo"));
  assert.deepEqual(mine.seenBy, ["Juan", "Rosa"]);
  assert.equal(pushes.length, 0);
});

test("without a key: everyone in the apartment is told once, and the answer reaches the guard", async () => {
  const [w] = await ask();
  assert.deepEqual([w.status, w.key, w.residentReachable], ["WAITING", null, true]);
  assert.equal((await ask())[0].id, w.id);
  assert.deepEqual(pushes.map((p) => p.residentId).sort(), ["ana", "leo"]);
  await call("saveDeliveryKey", { requestId: w.id, key: "482913" }, res("leo"));
  const got = await call("getDeliveryKey", { buildingId: "B", unitId: "U1", id: w.id }, guard());
  assert.deepEqual([got.status, got.key, got.residentName, got.seenBy], ["READY", "482913", "Nombre leo", ["Juan"]]);
});

test("the push never carries the key and says nothing else about the resident", async () => {
  await ask();
  assert.deepEqual(Object.keys(pushes[0]).sort(), ["buildingId", "carrier", "requestId", "residentId", "type"]);
});

test("the other answers, and an apartment without the app", async () => {
  const [w] = await ask();
  await call("answerDeliveryKey", { requestId: w.id, answer: "ON_MY_WAY" }, res("ana"));
  assert.equal((await call("getDeliveryKey", { buildingId: "B", unitId: "U1", id: w.id }, guard())).status, "ON_MY_WAY");
  await assert.rejects(call("answerDeliveryKey", { requestId: w.id, answer: "READY" }, res("ana")));
  const [x] = await call("requestDeliveryKey", { buildingId: "B", unitId: "U2", carrier: "DHL" }, guard());
  assert.equal(x.residentReachable, false);
});

test("used: the key is erased; the record of who saw it stays", async () => {
  await call("saveDeliveryKey", { carrier: "Amazon", key: "482913" }, res("ana"));
  const [k] = await ask();
  await call("closeDeliveryKey", { buildingId: "B", unitId: "U1", id: k.id, used: true }, guard());
  assert.equal(stored()[0].secret, undefined);
  assert.deepEqual([stored()[0].status, stored()[0].seenBy], ["USED", ["Juan"]]);
  assert.equal((await ask())[0].status, "WAITING");
});

test("giving up removes a pending request but never a saved key", async () => {
  const [w] = await ask();
  await call("closeDeliveryKey", { buildingId: "B", unitId: "U1", id: w.id, used: false }, guard());
  assert.equal(stored().length, 0);
  await assert.rejects(call("saveDeliveryKey", { requestId: w.id, key: "482913" }, res("ana")), /venci/);
  const s = await call("saveDeliveryKey", { carrier: "Amazon", key: "482913" }, res("ana"));
  await call("closeDeliveryKey", { buildingId: "B", unitId: "U1", id: s.id, used: false }, guard());
  assert.equal(stored().length, 1);
});

test("a key that did not work: ask again although one is saved", async () => {
  await call("saveDeliveryKey", { carrier: "Amazon", key: "111111" }, res("ana"));
  assert.equal((await ask(guard(), { askNew: true }))[0].status, "WAITING");
  assert.equal(pushes.length, 2);
});

test("an expired key is never served, even before the table purges it", async () => {
  await call("saveDeliveryKey", { carrier: "Amazon", key: "482913" }, res("ana"));
  stored()[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await ask())[0].status, "WAITING");
  assert.equal((await call("myDeliveryKeys", {}, res("ana"))).filter((k: any) => k.key).length, 0);
});

test("nobody reaches another apartment or building", async () => {
  const s = await call("saveDeliveryKey", { carrier: "Amazon", key: "482913" }, res("ana"));
  assert.deepEqual(await call("myDeliveryKeys", {}, res("eva")), []);
  assert.deepEqual(await call("myDeliveryKeys", {}, res("zoe", "OTRO")), []);
  await call("deleteDeliveryKey", { id: s.id }, res("eva"));
  assert.equal(stored().length, 1);
  await assert.rejects(call("answerDeliveryKey", { requestId: s.id, answer: "NO_KEY" }, res("eva")));
  await assert.rejects(ask(guard("X", "OTRO")));
  await assert.rejects(ask(res("ana")));
  await assert.rejects(call("myDeliveryKeys", {}, guard()));
  // A guard who guesses the id of a saved key does not see it without asking.
  assert.equal((await call("getDeliveryKey", { buildingId: "B", unitId: "U1", id: s.id }, guard())).key, null);
});

test("what counts as a key, and how long it lasts", () => {
  assert.equal(cleanSecret("  Casa  azul "), "Casa azul");
  for (const bad of ["12", "", "<b>123</b>", "1".repeat(31)]) assert.throws(() => cleanSecret(bad));
  assert.equal(new Date(endOfDay(Date.parse("2026-12-30T16:00:00Z"))).toISOString(), "2026-12-31T05:59:59.000Z");
  const late = Date.parse("2026-12-31T05:30:00Z");
  assert.equal(endOfDay(late), late + 7_200_000);
});
