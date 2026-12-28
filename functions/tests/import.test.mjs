/**
 * Moving a condominium in from another system — runs against a deployed environment.
 *
 * Creates a throwaway building, loads apartments twice (a repeat must change
 * nothing) and checks fees, opening balances, late fees and credit. Residents
 * are loaded without email, so no login is created and nothing is emailed.
 *
 *   ISOLATION_PREFIX / ISOLATION_TABLE / AWS_REGION / AWS_PROFILE as in the other suites
 *   npm run test:import
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";

const need = (k) => process.env[k] || (() => { throw new Error(`Missing env var ${k}`); })();
const PREFIX = need("ISOLATION_PREFIX"), TABLE = need("ISOLATION_TABLE");
const lambda = new LambdaClient({}), ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const B = `test-import-${randomUUID().slice(0, 8)}`;
const superadmin = { sub: "imp-super", groups: ["superadmins"] };
const outsider = { sub: "imp-admin", groups: ["admins"] };

async function call(fn, field, args, w = superadmin) {
  const identity = { sub: w.sub, username: w.sub, groups: w.groups, claims: { sub: w.sub, "cognito:groups": w.groups } };
  const event = { info: { fieldName: field, parentTypeName: "Mutation", selectionSetList: [] }, arguments: args, identity, request: { headers: {} } };
  const r = await lambda.send(new InvokeCommand({ FunctionName: `${PREFIX}-${fn}`, Payload: Buffer.from(JSON.stringify(event)) }));
  const body = JSON.parse(Buffer.from(r.Payload).toString() || "null");
  if (r.FunctionError) throw new Error(body?.errorMessage || "error");
  return body;
}
async function rows() {
  const out = []; let start;
  do {
    const r = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: "PK = :p", ExpressionAttributeValues: { ":p": `BLDG#${B}` }, ExclusiveStartKey: start }));
    out.push(...r.Items); start = r.LastEvaluatedKey;
  } while (start);
  return out;
}
const kind = (all, et) => all.filter((i) => i.entityType === et);
const input = {
  buildingId: B, balanceDate: "2026-01-31", defaultFee: 1000,
  units: [
    { tower: "Torre A", number: "101", monthlyFee: 1200.5, balance: 3500, residents: [{ fullName: "Prueba Uno", phone: "+525500000001" }, { fullName: "Prueba Dos" }] },
    { tower: "A", number: "102", monthlyFee: 0, residents: [{ fullName: "Prueba Tres" }] },
    { tower: "Torre A", number: "103", balance: -1500, residents: [{ fullName: "Prueba Cuatro" }] },
    { tower: "Torre B", number: "101", monthlyFee: 900, balance: -300, residents: [] },
  ],
};

before(async () => {
  const at = new Date().toISOString();
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { PK: `BLDG#${B}`, SK: "META", entityType: "BUILDING", id: B, name: "Prueba de carga", address: "-", createdAt: at, updatedAt: at } }));
});
after(async () => {
  const all = await rows();
  for (let i = 0; i < all.length; i += 25) {
    await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: all.slice(i, i + 25).map((x) => ({ DeleteRequest: { Key: { PK: x.PK, SK: x.SK } } })) } }));
  }
});

test("only UrbantIA can load or invite", async () => {
  await assert.rejects(call("admin-resolver", "importUnits", { input }, outsider));
  await assert.rejects(call("admin-resolver", "sendPendingInvitations", { buildingId: B }, outsider));
  await assert.rejects(call("finance-resolver", "setUnitFees", { buildingId: B, items: [{ unitId: "x", monthlyFee: 1 }] }, outsider));
});

test("creates towers, apartments, residents, fees and balances", async () => {
  const r = await call("admin-resolver", "importUnits", { input });
  assert.deepEqual({ ...r, warnings: 0 }, { towers: 2, units: 4, residents: 4, accounts: 0, owed: 3500, inFavor: 1800, warnings: 0 });
  const all = await rows();
  const [c] = kind(all, "CHARGE");
  assert.equal(kind(all, "CHARGE").length, 1);
  assert.equal(c.description, "Saldo anterior al 31/01/2026");
  assert.equal(c.period, "2025-12");
  assert.equal(kind(all, "FINANCE_CONFIG")[0].monthlyFee, 1000);
  assert.equal(kind(all, "PAYMENT").length, 0, "credit is not income");
});

test("loading the same file again changes nothing", async () => {
  const money = (all) => kind(all, "BALANCE").map((b) => [b.unitId, b.balance]).sort();
  const was = await rows();
  const r = await call("admin-resolver", "importUnits", { input });
  assert.deepEqual([r.towers, r.units, r.residents, r.owed, r.inFavor], [0, 0, 0, 0, 0]);
  assert.equal(r.warnings.length, 3);
  const is = await rows();
  assert.equal(is.length, was.length);
  assert.deepEqual(money(is), money(was));
});

test("old debt gets no automatic late fee", async () => {
  assert.equal(await call("finance-resolver", "applyLateFees", { buildingId: B }), 0);
});

test("each apartment is charged its own fee and credit is used first", async () => {
  assert.equal(await call("finance-resolver", "generateMonthlyCharges", { input: { buildingId: B, period: "2026-02", dueDate: "2026-02-10" } }), 3);
  const all = await rows();
  const unit = (t, n) => kind(all, "UNIT").find((u) => u.towerName === t && u.number === n).id;
  const of = (id) => ({ c: kind(all, "CHARGE").find((x) => x.unitId === id && x.type === "MONTHLY"), b: kind(all, "BALANCE").find((x) => x.unitId === id)?.balance });
  const a101 = of(unit("Torre A", "101")), a102 = of(unit("Torre A", "102")), a103 = of(unit("Torre A", "103")), b101 = of(unit("Torre B", "101"));
  assert.deepEqual([a101.c.amount, a101.c.status, a101.b], [1200.5, "PENDING", 4700.5]);
  assert.equal(a102.c, undefined, "fee 0 = no charge");
  assert.deepEqual([a103.c.amount, a103.c.status, a103.c.paidAmount, a103.b], [1000, "PAID", 1000, -500]);
  assert.deepEqual([b101.c.amount, b101.c.status, b101.c.paidAmount, b101.b], [900, "PARTIAL", 300, 600]);
});

test("a fee can be changed and returned to the general one", async () => {
  const id = kind(await rows(), "UNIT").find((u) => u.towerName === "Torre B").id;
  await call("finance-resolver", "setUnitFees", { buildingId: B, items: [{ unitId: id, monthlyFee: 950 }] });
  assert.equal((await call("finance-resolver", "getUnitBalance", { buildingId: B, unitId: id })).monthlyFee, 950);
  await call("finance-resolver", "setUnitFees", { buildingId: B, items: [{ unitId: id, monthlyFee: null }] });
  assert.equal((await call("finance-resolver", "getUnitBalance", { buildingId: B, unitId: id })).monthlyFee, 1000);
  await assert.rejects(call("finance-resolver", "setUnitFees", { buildingId: B, items: [{ unitId: id, monthlyFee: -1 }] }));
});

test("a payment covers the oldest debt first and what is left stays in favor", async () => {
  const id = (t, n, all) => kind(all, "UNIT").find((u) => u.towerName === t && u.number === n).id;
  const a101 = id("Torre A", "101", await rows());
  const pay = (amount, extra = {}) => call("finance-resolver", "registerPayment", { input: { buildingId: B, unitId: a101, amount, method: "CASH", ...extra } });
  await pay(4000);
  const state = (all) => ({
    old: kind(all, "CHARGE").find((c) => c.unitId === a101 && c.openingBalance),
    month: kind(all, "CHARGE").find((c) => c.unitId === a101 && c.type === "MONTHLY"),
    balance: kind(all, "BALANCE").find((b) => b.unitId === a101).balance,
  });
  let s = state(await rows());
  assert.deepEqual([s.old.status, s.month.status, s.month.paidAmount, s.balance], ["PAID", "PARTIAL", 500, 700.5]);
  await pay(1000, { chargeId: s.month.id });
  s = state(await rows());
  assert.deepEqual([s.month.status, s.month.paidAmount], ["PAID", 1200.5]);
  assert.equal(Math.round(s.balance * 100), -29950, "the rest is credit");
  await assert.rejects(pay(0));
});

test("generating the same month again, even at once, never duplicates", async () => {
  const input = { buildingId: B, period: "2026-03", dueDate: "2026-03-10" };
  const n = await Promise.all([1, 2, 3].map(() => call("finance-resolver", "generateMonthlyCharges", { input })));
  assert.equal(n.reduce((a, b) => a + b, 0), 3);
  assert.equal(kind(await rows(), "CHARGE").filter((c) => c.period === "2026-03").length, 3);
});

test("towers, apartments and residents are not left half deleted", async () => {
  const all = await rows();
  const unit = kind(all, "UNIT").find((u) => u.number === "102"), r = kind(all, "RESIDENT").find((x) => x.unitId === unit.id);
  await assert.rejects(call("admin-resolver", "deleteTower", { buildingId: B, towerId: unit.towerId }), /departamentos/);
  await assert.rejects(call("admin-resolver", "deleteUnit", { buildingId: B, unitId: unit.id }), /residentes/);
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { PK: `BLDG#${B}`, SK: "PASS#t1", gsi1pk: `RES#${r.id}`, gsi1sk: "PASS#2026", entityType: "VISIT_PASS", status: "ACTIVE" } }));
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { PK: `BLDG#${B}`, SK: "MEMBER#t1", entityType: "MEMBER", residentId: r.id, id: "t1" } }));
  await new Promise((ok) => setTimeout(ok, 1500));
  await call("admin-resolver", "deleteResident", { buildingId: B, residentId: r.id });
  const now = await rows();
  assert.equal(now.find((x) => x.SK === "PASS#t1").status, "REVOKED");
  assert.ok(!now.some((x) => x.SK === "MEMBER#t1" || x.SK === `RES#${r.id}`));
});

test("bad data is refused before writing", async () => {
  const n = (await rows()).length;
  await assert.rejects(call("admin-resolver", "importUnits", { input: { ...input, balanceDate: "31/01/2026" } }));
  await assert.rejects(call("admin-resolver", "importUnits", { input: { ...input, units: [{ tower: "C", number: "1" }, { tower: "C", number: "" }] } }));
  assert.equal((await rows()).length, n);
});
