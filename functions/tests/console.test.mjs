/**
 * UrbantIA console suite — runs against a deployed environment.
 *
 * Creates a throwaway building and checks: only UrbantIA reads the console,
 * usage counters move when the building is used, the bill follows the plan,
 * suspension blocks everyone but UrbantIA (support still works), client
 * errors and support tickets land on the right building. Everything it
 * creates is deleted at the end.
 *
 *   ISOLATION_PREFIX  Lambda name prefix, e.g. urbantia-dev
 *   ISOLATION_TABLE   DynamoDB table name
 *   AWS_REGION / AWS_PROFILE as usual
 *
 *   npm run test:console
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, BatchWriteCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";

function env(k) {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
const PREFIX = env("ISOLATION_PREFIX");
const TABLE = env("ISOLATION_TABLE");
const lambda = new LambdaClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const RUN = randomUUID().slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const who = {
  superadmin: { sub: `con-super-${RUN}`, groups: ["superadmins", "admins"], name: "Soporte" },
  admin: { sub: `con-admin-${RUN}`, groups: ["admins"], name: "Laura Admin", email: `con-${RUN}@example.com` },
  otherAdmin: { sub: `con-other-${RUN}`, groups: ["admins"] },
  guard: null,
  resident: null,
};

function identity(w) {
  if (!w) return null;
  const claims = { sub: w.sub, "cognito:groups": w.groups };
  if (w.buildingId) claims["custom:buildingId"] = w.buildingId;
  if (w.residentId) claims["custom:residentId"] = w.residentId;
  if (w.name) claims.name = w.name;
  if (w.email) claims.email = w.email;
  return { sub: w.sub, username: w.sub, groups: w.groups, claims };
}

async function call(fn, field, args, w, parent = "Query") {
  const event = { info: { fieldName: field, parentTypeName: parent, selectionSetList: [] }, arguments: args, identity: identity(w), request: { headers: {} } };
  const r = await lambda.send(new InvokeCommand({ FunctionName: `${PREFIX}-${fn}`, Payload: Buffer.from(JSON.stringify(event)) }));
  const body = r.Payload ? JSON.parse(Buffer.from(r.Payload).toString() || "null") : null;
  if (r.FunctionError) return { ok: false, errorType: body?.errorType, message: body?.errorMessage || "" };
  return { ok: true, data: body };
}
async function must(p, label) {
  const r = await p;
  assert.ok(r.ok, `${label}: expected success, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.data;
}
const denied = (r, type, label) => assert.ok(!r.ok && r.errorType === type, `${label}: expected ${type}, got ${JSON.stringify(r).slice(0, 300)}`);

const fx = {};

before(async () => {
  const S = who.superadmin;
  const b = await must(call("admin-resolver", "createBuilding", { input: { name: `CON ${RUN}`, address: "Prueba consola" } }, S, "Mutation"), "createBuilding");
  fx.id = b.id;
  fx.tower = await must(call("admin-resolver", "createTower", { input: { buildingId: b.id, name: "T1" } }, S, "Mutation"), "createTower");
  fx.unit = await must(call("admin-resolver", "createUnit", { input: { buildingId: b.id, towerId: fx.tower.id, number: "101" } }, S, "Mutation"), "createUnit");
  fx.resident = await must(
    call("admin-resolver", "createResident", { input: { buildingId: b.id, towerId: fx.tower.id, unitId: fx.unit.id, fullName: "Residente Con" } }, S, "Mutation"),
    "createResident",
  );
  who.guard = { sub: `con-guard-${RUN}`, groups: ["guardias"], buildingId: b.id };
  who.resident = { sub: `con-res-${RUN}`, groups: ["residentes"], buildingId: b.id, residentId: fx.resident.id };
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `BLDG#${b.id}`, SK: `ADMIN#${who.admin.sub}`, entityType: "BUILDING_ADMIN", buildingId: b.id, userId: who.admin.sub,
        email: who.admin.email, fullName: "Laura Admin", createdAt: new Date().toISOString(), createdBy: "console-test",
        gsi1pk: `ADMINUSER#${who.admin.sub}`, gsi1sk: `BLDG#${b.id}`,
      },
    }),
  );
});

after(async () => {
  if (!fx.id) return;
  let start;
  do {
    const r = await ddb.send(
      new QueryCommand({ TableName: TABLE, KeyConditionExpression: "PK = :pk", ExpressionAttributeValues: { ":pk": `BLDG#${fx.id}` }, ProjectionExpression: "PK, SK", ExclusiveStartKey: start }),
    );
    const keys = r.Items || [];
    for (let i = 0; i < keys.length; i += 25) {
      await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: keys.slice(i, i + 25).map((k) => ({ DeleteRequest: { Key: k } })) } }));
    }
    start = r.LastEvaluatedKey;
  } while (start);
  // The foreign admin's report has no building: it lands under PLATFORM.
  const plat = await ddb.send(
    new QueryCommand({
      TableName: TABLE, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)", FilterExpression: "contains(message, :run)",
      ExpressionAttributeValues: { ":pk": "PLATFORM", ":sk": "ERR#", ":run": RUN }, ProjectionExpression: "PK, SK",
    }),
  );
  for (const k of plat.Items || []) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: k }));
  for (const w of [who.resident, who.admin, who.otherAdmin, who.guard]) {
    if (!w) continue;
    const r = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: "PK = :pk", ExpressionAttributeValues: { ":pk": `ERRQ#${w.sub}` }, ProjectionExpression: "PK, SK" }));
    for (const k of r.Items || []) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: k }));
  }
});

test("only UrbantIA reads the console", async () => {
  denied(await call("console-resolver", "consoleOverview", {}, who.admin), "UnauthorizedError", "admin overview");
  denied(await call("console-resolver", "consoleTenant", { buildingId: fx.id }, who.admin), "UnauthorizedError", "admin tenant");
  denied(await call("console-resolver", "setTenantInfo", { input: { buildingId: fx.id, status: "SUSPENDED" } }, who.admin, "Mutation"), "UnauthorizedError", "admin suspends");
  denied(await call("console-resolver", "listSupportTickets", { buildingId: fx.id }, who.otherAdmin), "UnauthorizedError", "other admin tickets");
});

test("bill follows the plan and the contracted departments", async () => {
  const S = who.superadmin;
  // Caseta package of the public calculator: Paquetes + Visitas, 1 caseta, 1 admin.
  await must(call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["PACKAGES", "VISITS"], guardStations: 1, adminSeats: 1 } }, S, "Mutation"), "plan");
  const t = await must(
    call("console-resolver", "setTenantInfo", { input: { buildingId: fx.id, contractedUnits: 120, contactName: "Laura", contactEmail: "laura@example.com", contactPhone: "+525500000000" } }, S, "Mutation"),
    "setTenantInfo",
  );
  assert.equal(t.bill.monthly, 1168, JSON.stringify(t.bill));
  assert.equal(t.units, 1);
  assert.equal(t.contractedUnits, 120);
  assert.equal(t.status, "ACTIVE");
  // Everything: 120 × 14 + 299 + 349
  await must(call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["PACKAGES", "VISITS", "AMENITIES", "COMMUNITY", "ASSEMBLIES", "FINANCE", "ASSISTANT", "ADMIN_ASSISTANT"], guardStations: 1, adminSeats: 1 } }, S, "Mutation"), "plan all");
  const d = await must(call("console-resolver", "consoleTenant", { buildingId: fx.id }, S), "consoleTenant");
  assert.equal(d.bill.monthly, 2328, JSON.stringify(d.bill));
  // Validation
  const bad = await call("console-resolver", "setTenantInfo", { input: { buildingId: fx.id, contractedUnits: 0 } }, S, "Mutation");
  assert.ok(!bad.ok && /departamentos/.test(bad.message), JSON.stringify(bad));
});

test("usage counters move when the building is used", async () => {
  const S = who.superadmin, G = who.guard, R = who.resident;
  const before = (await must(call("console-resolver", "consoleTenant", { buildingId: fx.id }, S), "before")).usage;
  await must(
    call("register-package", "registerPackage", { input: { buildingId: fx.id, towerId: fx.tower.id, unitId: fx.unit.id, residentId: R.residentId, carrier: "DHL" } }, G, "Mutation"),
    "registerPackage",
  );
  await must(call("visitors-resolver", "createVisitPass", { input: { visitorName: "Visita Prueba", validFrom: new Date().toISOString().slice(0, 10), validUntil: new Date().toISOString().slice(0, 10) } }, R, "Mutation"), "createVisitPass");
  const after = (await must(call("console-resolver", "consoleTenant", { buildingId: fx.id }, S), "after")).usage;
  assert.equal(after.packages, before.packages + 1, `packages ${JSON.stringify(after)}`);
  assert.equal(after.passes, before.passes + 1, `passes ${JSON.stringify(after)}`);
});

test("client errors land on the reporter's building", async () => {
  const S = who.superadmin;
  assert.equal((await must(call("console-resolver", "reportClientError", { input: { source: "app", where: "PackagesScreen", message: `Prueba ${RUN}`, appVersion: "1.0.0", platform: "ios" } }, who.resident, "Mutation"), "report")), true);
  // An admin naming a building they do not manage: stored without a building.
  await must(call("console-resolver", "reportClientError", { input: { source: "panel", where: "Finanzas", message: `Ajeno ${RUN}`, buildingId: fx.id } }, who.otherAdmin, "Mutation"), "foreign report");
  const errs = await must(call("console-resolver", "listTenantErrors", { buildingId: fx.id, source: "app" }, S), "listTenantErrors");
  const mine = errs.items.find((e) => e.message === `Prueba ${RUN}`);
  assert.ok(mine, JSON.stringify(errs).slice(0, 400));
  assert.equal(mine.role, "resident");
  assert.equal(mine.platform, "ios");
  assert.ok(!errs.items.some((e) => e.message === `Ajeno ${RUN}`), "foreign report must not land on this building");
  const d = await must(call("console-resolver", "consoleTenant", { buildingId: fx.id }, S), "tenant");
  assert.ok(d.usage.clientErrors >= 1);
  assert.ok(d.lastErrorAt);
});

test("support tickets: admin writes, UrbantIA answers and resolves", async () => {
  const S = who.superadmin, A = who.admin;
  const t = await must(call("console-resolver", "createSupportTicket", { input: { buildingId: fx.id, subject: "No llegan avisos", body: "Desde ayer los residentes no reciben avisos de paquetes.", category: "FAILURE" } }, A, "Mutation"), "create");
  assert.equal(t.status, "OPEN");
  assert.equal(t.createdByName, "Laura Admin");
  const short = await call("console-resolver", "createSupportTicket", { input: { buildingId: fx.id, subject: "x", body: "y" } }, A, "Mutation");
  assert.ok(!short.ok);
  denied(await call("console-resolver", "setSupportTicketStatus", { input: { buildingId: fx.id, id: t.id, status: "RESOLVED" } }, A, "Mutation"), "UnauthorizedError", "admin resolves");

  const all = await must(call("console-resolver", "listAllSupportTickets", {}, S), "all open");
  assert.ok(all.some((x) => x.id === t.id));
  const r1 = await must(call("console-resolver", "replySupportTicket", { input: { buildingId: fx.id, id: t.id, text: "Lo revisamos, gracias." } }, S, "Mutation"), "staff reply");
  assert.equal(r1.replies[0].staff, true);
  assert.equal(r1.replies[0].name, "UrbantIA");
  const done = await must(call("console-resolver", "setSupportTicketStatus", { input: { buildingId: fx.id, id: t.id, status: "RESOLVED" } }, S, "Mutation"), "resolve");
  assert.equal(done.status, "RESOLVED");
  // The admin writing back reopens it.
  const again = await must(call("console-resolver", "replySupportTicket", { input: { buildingId: fx.id, id: t.id, text: "Volvió a pasar hoy." } }, A, "Mutation"), "admin reply");
  assert.equal(again.status, "OPEN");
  const mine = await must(call("console-resolver", "listSupportTickets", { buildingId: fx.id }, A), "admin list");
  assert.equal(mine[0].replies.length, 2);
});

test("suspension blocks everyone but UrbantIA; support still works", async () => {
  const S = who.superadmin, A = who.admin, G = who.guard, R = who.resident;
  const t = await must(call("console-resolver", "setTenantInfo", { input: { buildingId: fx.id, status: "SUSPENDED" } }, S, "Mutation"), "suspend");
  assert.equal(t.status, "SUSPENDED");
  // Status is cached 60 s per container (like plans).
  await sleep(61_000);
  denied(await call("packages-resolver", "listMyPackages", { residentId: R.residentId }, R), "TenantSuspendedError", "resident");
  denied(await call("register-package", "registerPackage", { input: { buildingId: fx.id, towerId: fx.tower.id, unitId: fx.unit.id, residentId: R.residentId, carrier: "DHL" } }, G, "Mutation"), "TenantSuspendedError", "guard register");
  denied(await call("admin-resolver", "listResidents", { buildingId: fx.id }, A), "TenantSuspendedError", "admin");
  // UrbantIA keeps working; the admin can still ask for help and report errors.
  await must(call("admin-resolver", "listResidents", { buildingId: fx.id }, S), "superadmin listResidents");
  await must(call("console-resolver", "createSupportTicket", { input: { buildingId: fx.id, subject: "Reactivar servicio", body: "Ya hicimos el pago del mes, por favor reactiven." } }, A, "Mutation"), "ticket while suspended");
  await must(call("console-resolver", "reportClientError", { input: { source: "app", where: "Login", message: "suspendido" } }, R, "Mutation"), "error while suspended");

  await must(call("console-resolver", "setTenantInfo", { input: { buildingId: fx.id, status: "ACTIVE" } }, S, "Mutation"), "reactivate");
  await sleep(61_000);
  await must(call("packages-resolver", "listMyPackages", { residentId: R.residentId }, R), "resident after reactivation");
});

test("overview lists the building with totals", async () => {
  const o = await must(call("console-resolver", "consoleOverview", {}, who.superadmin), "overview");
  const t = o.tenants.find((x) => x.building.id === fx.id);
  assert.ok(t, "building in overview");
  assert.equal(t.bill.monthly, 2328);
  assert.ok(t.openTickets >= 1);
  assert.ok(o.totals.tenants >= 1);
  assert.match(o.month, /^\d{4}-\d{2}$/);
});
