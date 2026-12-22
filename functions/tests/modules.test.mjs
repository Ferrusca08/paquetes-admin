/**
 * Contracted modules suite — runs against a deployed environment.
 *
 * Creates a throwaway building, gives it a plan with only Paquetes, and checks
 * that every other module is refused (MODULE_DISABLED) for residents, guards
 * and administrators, while Paquetes and the always-included features keep
 * working. Everything it creates is deleted at the end.
 *
 *   ISOLATION_PREFIX  Lambda name prefix, e.g. urbantia-dev
 *   ISOLATION_TABLE   DynamoDB table name
 *   AWS_REGION / AWS_PROFILE as usual
 *
 *   npm run test:modules
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";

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
const today = new Date().toISOString().slice(0, 10);

const who = {
  superadmin: { sub: `mod-super-${RUN}`, groups: ["superadmins", "admins"] },
  admin: { sub: `mod-admin-${RUN}`, groups: ["admins"] },
  guard: null,
  resident: null,
};

function identity(w) {
  if (!w) return null;
  const claims = { sub: w.sub, "cognito:groups": w.groups };
  if (w.buildingId) claims["custom:buildingId"] = w.buildingId;
  if (w.residentId) claims["custom:residentId"] = w.residentId;
  return { sub: w.sub, username: w.sub, groups: w.groups, claims };
}

async function call(fn, field, args, w, parent = "Query") {
  const event = { info: { fieldName: field, parentTypeName: parent }, arguments: args, identity: identity(w), request: { headers: {} } };
  const r = await lambda.send(new InvokeCommand({ FunctionName: `${PREFIX}-${fn}`, Payload: Buffer.from(JSON.stringify(event)) }));
  const body = r.Payload ? JSON.parse(Buffer.from(r.Payload).toString() || "null") : null;
  if (r.FunctionError) return { ok: false, errorType: body?.errorType, message: body?.errorMessage || "" };
  return { ok: true, data: body };
}

const off = (r, label) =>
  assert.ok(!r.ok && r.errorType === "ModuleDisabledError", `${label}: expected MODULE_DISABLED, got ${JSON.stringify(r).slice(0, 300)}`);
const on = (r, label) => assert.ok(r.ok, `${label}: expected success, got ${JSON.stringify(r).slice(0, 300)}`);
async function must(p, label) {
  const r = await p;
  on(r, label);
  return r.data;
}

const fx = {};

before(async () => {
  const S = who.superadmin;
  const b = await must(call("admin-resolver", "createBuilding", { input: { name: `MOD ${RUN}`, address: "Prueba" } }, S, "Mutation"), "createBuilding");
  fx.id = b.id;
  assert.deepEqual(b.plan.modules.length, 8, "a new building starts with every module");
  fx.tower = await must(call("admin-resolver", "createTower", { input: { buildingId: b.id, name: "T1" } }, S, "Mutation"), "createTower");
  fx.unit = await must(call("admin-resolver", "createUnit", { input: { buildingId: b.id, towerId: fx.tower.id, number: "101" } }, S, "Mutation"), "createUnit");
  fx.resident = await must(
    call("admin-resolver", "createResident", { input: { buildingId: b.id, towerId: fx.tower.id, unitId: fx.unit.id, fullName: "Residente Mod" } }, S, "Mutation"),
    "createResident",
  );
  who.guard = { sub: `mod-guard-${RUN}`, groups: ["guardias"], buildingId: b.id };
  who.resident = { sub: `mod-res-${RUN}`, groups: ["residentes"], buildingId: b.id, residentId: fx.resident.id };
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `BLDG#${b.id}`, SK: `ADMIN#${who.admin.sub}`, entityType: "BUILDING_ADMIN", buildingId: b.id, userId: who.admin.sub,
        email: `mod-${RUN}@example.com`, fullName: "Admin Mod", createdAt: new Date().toISOString(), createdBy: "modules-test",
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
});

test("only UrbantIA can change a plan", async () => {
  const r = await call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["PACKAGES", "FINANCE"] } }, who.admin, "Mutation");
  assert.ok(!r.ok && r.errorType === "UnauthorizedError", JSON.stringify(r));
});

test("plan validation", async () => {
  const S = who.superadmin;
  const bad = await call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["NOPE"] } }, S, "Mutation");
  assert.ok(!bad.ok && /desconocido/.test(bad.message), JSON.stringify(bad));
  // One admin exists already: 0 seats is invalid, and the cap can't go below the admins it has.
  const zero = await call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: [], adminSeats: 0 } }, S, "Mutation");
  assert.ok(!zero.ok, JSON.stringify(zero));
});

test("a Paquetes-only plan", async () => {
  const S = who.superadmin;
  const b = await must(
    call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["PACKAGES"], guardStations: 2, adminSeats: 1 } }, S, "Mutation"),
    "setBuildingPlan",
  );
  assert.deepEqual(b.plan, { modules: ["PACKAGES"], guardStations: 2, adminSeats: 1 });
  // Plans are cached for 60 s per Lambda container; containers that read the
  // old plan earlier in this run would still allow. This run never read it
  // before, except admin-resolver, which forgets it on change.

  const { id } = fx;
  const R = who.resident, G = who.guard, A = who.admin;

  // Plan visible to the apps
  const prof = await must(call("admin-resolver", "getMyProfile", {}, R), "getMyProfile");
  assert.deepEqual(prof.modules, ["PACKAGES"]);
  const got = await must(call("admin-resolver", "getBuilding", { id }, A), "getBuilding");
  assert.deepEqual(got.plan.modules, ["PACKAGES"]);

  // Paquetes and always-included features work
  on(await call("packages-resolver", "listMyPackages", { residentId: R.residentId }, R), "resident listMyPackages");
  on(await call("packages-resolver", "listPackagesByStatus", { buildingId: id, status: "PENDING" }, G), "guard listPackagesByStatus");
  on(await call("register-package", "registerPackage", { input: { buildingId: id, towerId: fx.tower.id, unitId: fx.unit.id, residentId: R.residentId, carrier: "DHL" } }, G, "Mutation"), "guard registerPackage");
  on(await call("get-upload-url", "getUploadUrl", { input: { buildingId: id, fileExtension: "jpg", purpose: "label" } }, G, "Mutation"), "label upload");
  on(await call("admin-resolver", "listResidents", { buildingId: id }, A), "admin listResidents");
  on(await call("admin-resolver", "listDocuments", { buildingId: id }, R), "resident listDocuments");
  on(await call("operations-resolver", "listShifts", { buildingId: id }, A), "admin listShifts");

  // Everything else is refused, for every role
  off(await call("visitors-resolver", "listMyVisitPasses", {}, R), "resident listMyVisitPasses");
  off(await call("visitors-resolver", "createVisitPass", { input: { buildingId: id, residentId: R.residentId, visitorName: "V", validFrom: today, validUntil: today } }, R, "Mutation"), "resident createVisitPass");
  off(await call("visitors-resolver", "listExpectedVisits", { buildingId: id }, G), "guard listExpectedVisits");
  off(await call("get-upload-url", "getUploadUrl", { input: { buildingId: id, fileExtension: "jpg", purpose: "id" } }, G, "Mutation"), "ID upload");
  off(await call("amenities-resolver", "listAmenities", { buildingId: id }, R), "resident listAmenities");
  off(await call("amenities-resolver", "listReservations", { buildingId: id }, A), "admin listReservations");
  off(await call("admin-resolver", "listAnnouncements", { buildingId: id }, R), "resident listAnnouncements");
  off(await call("admin-resolver", "listMyReports", {}, R), "resident listMyReports");
  off(await call("admin-resolver", "listReports", { buildingId: id }, A), "admin listReports");
  off(await call("assemblies-resolver", "listAssemblies", { buildingId: id }, R), "resident listAssemblies");
  off(await call("finance-resolver", "getUnitBalance", { buildingId: id, unitId: fx.unit.id }, R), "resident getUnitBalance");
  off(await call("finance-resolver", "listCharges", { buildingId: id }, A), "admin listCharges");
  off(await call("assistant-resolver", "askAssistant", { message: "hola" }, R, "Mutation"), "resident askAssistant");
  off(await call("assistant-resolver", "askAdminAssistant", { buildingId: id, message: "hola" }, A, "Mutation"), "admin askAdminAssistant");

  // UrbantIA staff keep access for support
  on(await call("finance-resolver", "listCharges", { buildingId: id }, S), "superadmin listCharges");
});

test("admin seats cap", async () => {
  const S = who.superadmin;
  // Plan has 1 seat and the building has 1 admin: a lower cap than the admins it has is refused.
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: `BLDG#${fx.id}`, SK: `ADMIN#mod-admin2-${RUN}`, entityType: "BUILDING_ADMIN", buildingId: fx.id, userId: `mod-admin2-${RUN}`, gsi1pk: `ADMINUSER#mod-admin2-${RUN}`, gsi1sk: `BLDG#${fx.id}` },
    }),
  );
  const r = await call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: ["PACKAGES"], adminSeats: 1 } }, S, "Mutation");
  assert.ok(!r.ok && /ya tiene 2 administradores/.test(r.message), JSON.stringify(r));
  // Adding an admin over the cap: plan says 1, building has 2.
  const add = await call("admin-resolver", "addBuildingAdmin", { input: { buildingId: fx.id, email: `nobody-${RUN}@example.invalid`, fullName: "Nadie Prueba" } }, S, "Mutation");
  assert.ok(!add.ok, JSON.stringify(add));
});

test("back to every module", async () => {
  const all = ["PACKAGES", "VISITS", "AMENITIES", "COMMUNITY", "ASSEMBLIES", "FINANCE", "ASSISTANT", "ADMIN_ASSISTANT"];
  const b = await must(call("admin-resolver", "setBuildingPlan", { input: { buildingId: fx.id, modules: all, adminSeats: null } }, who.superadmin, "Mutation"), "setBuildingPlan all");
  assert.equal(b.plan.modules.length, 8);
  assert.equal(b.plan.adminSeats, null);
});
