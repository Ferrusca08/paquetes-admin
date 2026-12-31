// Dates of visit passes, "indefinido" included, against an in-memory table (no network). Run: npm run test:visit-dates
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler, NO_END_DATE, passState } from "../visitors-resolver/handler.ts";

let puts: any[] = [], updates: any[] = [];
(DynamoDBDocumentClient.prototype as any).send = async (cmd: any) => {
  const kind = cmd.constructor.name;
  if (kind === "PutCommand") { puts.push(cmd.input.Item); return {}; }
  if (kind === "QueryCommand") return { Items: [] };
  if (kind === "UpdateCommand") {
    if (!/revoked/.test(cmd.input.UpdateExpression)) return {}; // usage counters
    updates.push(cmd.input);
    return { Attributes: { ...puts.at(-1), status: "REVOKED" } };
  }
  if (kind === "GetCommand") {
    return { Item: { id: "R", buildingId: "B", fullName: "Ana Torres", towerId: "T", unitId: "U", unitNumber: "101" } };
  }
  throw new Error(kind);
};
const ymd = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date(Date.now() + n * 864e5));
const call = (fieldName: string, args: any): Promise<any> =>
  (handler as any)({
    info: { fieldName }, arguments: args, request: { headers: {} },
    identity: { sub: "R", groups: ["residentes"], claims: { "custom:buildingId": "B", "custom:residentId": "R" } },
  });
const create = (input: any) => call("createVisitPass", { input: { visitorName: "Luis", validFrom: ymd(0), validUntil: ymd(0), maxUses: null, ...input } });
const staff = { kind: "STAFF", days: [0, 1, 2, 3, 4, 5, 6], startTime: "00:00", endTime: "23:59" };

beforeEach(() => { puts = []; updates = []; });

test("guests and staff can have no end date, and the pass is never purged on its own", async () => {
  for (const x of [{ kind: "INDIVIDUAL" }, { kind: "GUEST" }, staff]) {
    const p = await create({ ...x, validUntil: NO_END_DATE });
    assert.equal(p.state, "VALID");
    assert.equal("ttl" in puts.at(-1), false);
    assert.equal(passState(puts.at(-1), new Date(Date.now() + 5 * 365 * 864e5)), "VALID");
  }
});
test("events need an end date", async () => {
  await assert.rejects(create({ kind: "GROUP", validUntil: NO_END_DATE }), /fecha de fin/);
});
test("the usual limits still apply to passes with an end date", async () => {
  await create({ validUntil: ymd(30) });
  assert.ok(puts.at(-1).ttl > Date.now() / 1000);
  await assert.rejects(create({ validUntil: ymd(31) }), /31/);
  await assert.rejects(create({ validUntil: "2099-12-30" }), /31/);
  await create({ ...staff, validUntil: ymd(365) });
  await assert.rejects(create({ ...staff, validUntil: ymd(366) }), /366/);
});
test("cancelling ends it and schedules the purge", async () => {
  await create({ kind: "GUEST", validUntil: NO_END_DATE });
  assert.equal((await call("cancelVisitPass", { passId: "x" })).state, "REVOKED");
  assert.ok(updates[0].ExpressionAttributeValues[":ttl"] > Date.now() / 1000 + 29 * 86400);
});
