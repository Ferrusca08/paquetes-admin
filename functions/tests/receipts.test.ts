// Review of fee receipts against an in-memory table (no network). Run: npm run test:receipts
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SNSClient } from "@aws-sdk/client-sns";
import { handler } from "../finance-resolver/handler.ts";

process.env.NOTIFICATION_TOPIC_ARN = "t";
let pushes: any[] = [];
(SNSClient.prototype as any).send = async (c: any) => { pushes.push(JSON.parse(c.input.Message)); return {}; };
const db = new Map<string, any>();
const at = (k: any) => `${k.PK}|${k.SK}`;
/** Just enough of the update language for this file: SET a = :v (or #a), REMOVE a, and "#s = :pending". */
(DynamoDBDocumentClient.prototype as any).send = async (cmd: any) => {
  const i = cmd.input, kind = cmd.constructor.name;
  if (kind === "GetCommand") return { Item: structuredClone(db.get(at(i.Key))) };
  if (kind === "PutCommand") { db.set(at(i.Item), structuredClone(i.Item)); return {}; }
  if (kind === "QueryCommand") {
    const v = i.ExpressionAttributeValues, pk = v[":pk"], sk = v[":sk"] ?? v[":pfx"] ?? "";
    const key = i.IndexName ? [i.IndexName.toLowerCase() + "pk", i.IndexName.toLowerCase() + "sk"] : ["PK", "SK"];
    return { Items: [...db.values()].filter((x) => x[key[0]] === pk && String(x[key[1]] ?? "").startsWith(sk)).map((x) => structuredClone(x)) };
  }
  if (kind === "UpdateCommand") {
    const it = structuredClone(db.get(at(i.Key)) ?? { ...i.Key }), v = i.ExpressionAttributeValues ?? {}, n = (k: string) => i.ExpressionAttributeNames?.[k] ?? k;
    if (/#s = :pending/.test(i.ConditionExpression ?? "") && it.status !== "PENDING") throw Object.assign(new Error("c"), { name: "ConditionalCheckFailedException" });
    const [set, remove = ""] = i.UpdateExpression.replace(/^SET /, "").split(" REMOVE ");
    for (const m of set.matchAll(/([#\w]+) = (:\w+)(?=,|$| )/g)) it[n(m[1])] = v[m[2]];
    for (const k of remove.split(",").map((x: string) => x.trim()).filter(Boolean)) delete it[n(k)];
    db.set(at(i.Key), it);
    return { Attributes: structuredClone(it) };
  }
  throw new Error(kind);
};
const run = (field: string, args: any, identity: any): Promise<any> => (handler as any)({ info: { fieldName: field }, arguments: args, request: { headers: {} }, identity });
const admin = { sub: "adm", groups: ["superadmins", "admins"], claims: {} };
const resident = { sub: "R", groups: ["residentes"], claims: { "custom:buildingId": "B", "custom:residentId": "R" } };
const review = (o: any) => run("reviewPaymentReceipt", { input: { buildingId: "B", receiptId: "r1", ...o } }, admin);
const DETAIL = "Transferiste 1000 y la cuota es de 2400";
const receipt = () => db.get("BLDG#B|RCPT#r1");

beforeEach(() => {
  db.clear(); pushes = [];
  const put = (o: any) => db.set(at(o), o);
  put({ PK: "BLDG#B", SK: "META" });
  put({ PK: "BLDG#B", SK: "UNIT#U", id: "U", number: "101", towerName: "Dublin" });
  put({ PK: "BLDG#B", SK: "RES#R", id: "R", unitId: "U", fullName: "Ana" });
  put({ PK: "BLDG#B", SK: "RCPT#r1", gsi1pk: "RES#R", gsi1sk: "RCPT#1", id: "r1", buildingId: "B", unitId: "U", residentId: "R", amount: 1000, paidDate: "2026-12-20", method: "SPEI", s3Key: "receipt/B/R/x.jpg", status: "PENDING", createdAt: "2026-12-20T00:00:00Z" });
});

test("rejecting needs a reason and an explanation; the resident reads both", async () => {
  await assert.rejects(review({ approve: false }), /motivo/);
  await assert.rejects(review({ approve: false, note: "El monto no corresponde" }), /más detalle/);
  await assert.rejects(review({ approve: false, note: "El monto no corresponde", detail: "corto" }), /más detalle/);
  assert.equal(receipt().status, "PENDING"); assert.equal(pushes.length, 0);
  const r = await review({ approve: false, note: "El monto no corresponde", detail: DETAIL });
  assert.deepEqual([r.status, r.reviewNote, r.reviewDetail], ["REJECTED", "El monto no corresponde", DETAIL]);
  assert.deepEqual([pushes[0].type, pushes[0].approved, pushes[0].reason, pushes[0].receiptId], ["RECEIPT_REVIEWED", false, "El monto no corresponde", "r1"]);
  const [mine] = (await run("listMyPaymentReceipts", {}, resident)).items;
  assert.equal(mine.reviewDetail, DETAIL);
  assert.equal([...db.values()].filter((x) => x.entityType === "PAYMENT").length, 0); // no money moved
  await assert.rejects(review({ approve: true }), /ya fue revisado/);
});
test("approving registers the payment, once, and says for how much", async () => {
  const r = await review({ approve: true, amount: 900 });
  assert.deepEqual([r.status, r.amount, r.sentAmount], ["APPROVED", 900, 1000]);
  assert.ok(r.paymentId);
  assert.deepEqual([pushes.length, pushes[0].approved, pushes[0].amount], [1, true, 900]);
  await assert.rejects(review({ approve: true }), /ya fue revisado/);
  assert.equal([...db.values()].filter((x) => x.entityType === "PAYMENT").length, 1);
});
test("if the payment can't be registered the receipt goes back to review, without a notice", async () => {
  await assert.rejects(review({ approve: true, amount: 0 }), /monto/);
  assert.equal(receipt().status, "PENDING"); assert.equal(pushes.length, 0);
});
test("the administration's phone: validated, and kept when an older panel saves", async () => {
  const cfg = (o: any) => run("setFinanceConfig", { input: { buildingId: "B", monthlyFee: 2400, ...o } }, admin);
  assert.equal((await cfg({ adminPhone: "55 1234 5678" })).adminPhone, "5512345678");
  assert.equal((await cfg({})).adminPhone, "5512345678");
  await assert.rejects(cfg({ adminPhone: "123" }), /10 dígitos/);
  assert.equal((await cfg({ adminPhone: null })).adminPhone, undefined);
  assert.equal((await run("getFinanceConfig", { buildingId: "B" }, resident)).monthlyFee, 2400);
});
