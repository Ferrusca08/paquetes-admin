/**
 * Tenant isolation suite — runs against a deployed environment.
 *
 * Builds two throwaway buildings (A and B) through the real Lambdas, then calls
 * every kind of operation as users of A against B's data and expects a denial.
 * Positive controls check that the same users can still reach their own data,
 * so a broken fixture can't make the suite pass by accident. Everything it
 * creates is deleted at the end.
 *
 *   ISOLATION_PREFIX        Lambda name prefix, e.g. urbantia-dev
 *   ISOLATION_TABLE         DynamoDB table name
 *   ISOLATION_USER_POOL_ID  Cognito user pool id
 *   ISOLATION_CLIENT_ID     Cognito app client id (mobile)
 *   AWS_REGION / AWS_PROFILE as usual
 *
 *   npm run test:isolation
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminAddUserToGroupCommand,
  AdminDeleteUserCommand,
  InitiateAuthCommand,
  UpdateUserAttributesCommand,
  SignUpCommand,
} from "@aws-sdk/client-cognito-identity-provider";

function env(k) {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
const PREFIX = env("ISOLATION_PREFIX");
const TABLE = env("ISOLATION_TABLE");
const POOL = env("ISOLATION_USER_POOL_ID");
const CLIENT = env("ISOLATION_CLIENT_ID");

const lambda = new LambdaClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});

const RUN = randomUUID().slice(0, 8);

// ─── Identities (forged AppSync identities, as AppSync would pass them) ─────

const who = {
  superadmin: { sub: `iso-super-${RUN}`, groups: ["superadmins", "admins"] },
  adminA: { sub: `iso-admin-a-${RUN}`, groups: ["admins"] },
  adminNone: { sub: `iso-admin-none-${RUN}`, groups: ["admins"] },
  guardA: null, // filled once building A exists
  guardNoBuilding: { sub: `iso-guard-x-${RUN}`, groups: ["guardias"] },
  residentA: null,
  anonymous: null,
};

function identity(w) {
  if (!w) return null;
  const claims = { sub: w.sub, "cognito:groups": w.groups };
  if (w.buildingId) claims["custom:buildingId"] = w.buildingId;
  if (w.residentId) claims["custom:residentId"] = w.residentId;
  return { sub: w.sub, username: w.sub, groups: w.groups, claims };
}

/** Invoke a resolver Lambda the way AppSync does. */
async function call(fn, field, args, w, parent = "Query") {
  const event = {
    info: { fieldName: field, parentTypeName: parent },
    arguments: args,
    identity: identity(w),
    request: { headers: {} },
  };
  const r = await lambda.send(
    new InvokeCommand({ FunctionName: `${PREFIX}-${fn}`, Payload: Buffer.from(JSON.stringify(event)) }),
  );
  const body = r.Payload ? JSON.parse(Buffer.from(r.Payload).toString() || "null") : null;
  if (r.FunctionError) {
    return { ok: false, errorType: body?.errorType, message: body?.errorMessage || "" };
  }
  return { ok: true, data: body };
}

const isDenied = (r) =>
  !r.ok && (r.errorType === "UnauthorizedError" || /^Unauthorized/i.test(r.message));

function assertDenied(r, label) {
  assert.ok(isDenied(r), `${label}: expected a denial, got ${JSON.stringify(r).slice(0, 300)}`);
}
function assertAllowed(r, label) {
  assert.ok(r.ok, `${label}: expected success, got ${JSON.stringify(r).slice(0, 300)}`);
}
async function must(p, label) {
  const r = await p;
  assertAllowed(r, label);
  return r.data;
}

// ─── Fixtures ───────────────────────────────────────────────────────────────

const fx = { A: {}, B: {} };
const cognitoUsers = [];
const today = new Date().toISOString().slice(0, 10);
const period = today.slice(0, 7);

async function makeBuilding(tag) {
  const S = who.superadmin;
  const b = await must(
    call("admin-resolver", "createBuilding", { input: { name: `ISO ${tag} ${RUN}`, address: "Prueba" } }, S, "Mutation"),
    `createBuilding ${tag}`,
  );
  const tower = await must(
    call("admin-resolver", "createTower", { input: { buildingId: b.id, name: "T1" } }, S, "Mutation"),
    "createTower",
  );
  const unit = await must(
    call("admin-resolver", "createUnit", { input: { buildingId: b.id, towerId: tower.id, number: "101" } }, S, "Mutation"),
    "createUnit",
  );
  // No email: no Cognito login, no invitation sent.
  const resident = await must(
    call(
      "admin-resolver",
      "createResident",
      { input: { buildingId: b.id, towerId: tower.id, unitId: unit.id, fullName: `Residente ${tag}` } },
      S,
      "Mutation",
    ),
    "createResident",
  );
  const pkg = await must(
    call(
      "register-package",
      "registerPackage",
      { input: { buildingId: b.id, towerId: tower.id, unitId: unit.id, residentId: resident.id, carrier: "DHL" } },
      S,
      "Mutation",
    ),
    "registerPackage",
  );
  const amenity = await must(
    call(
      "amenities-resolver",
      "createAmenity",
      {
        input: {
          buildingId: b.id, name: "Asador", capacity: 2, slotMinutes: 60,
          openTime: "00:00", closeTime: "23:59", days: [0, 1, 2, 3, 4, 5, 6],
        },
      },
      S,
      "Mutation",
    ),
    "createAmenity",
  );
  const pass = await must(
    call(
      "visitors-resolver",
      "createVisitPass",
      { input: { buildingId: b.id, residentId: resident.id, visitorName: "Visita", validFrom: today, validUntil: today } },
      S,
      "Mutation",
    ),
    "createVisitPass",
  );
  await must(
    call("finance-resolver", "setFinanceConfig", { input: { buildingId: b.id, monthlyFee: 1000 } }, S, "Mutation"),
    "setFinanceConfig",
  );
  const charge = await must(
    call(
      "finance-resolver",
      "createCharge",
      {
        input: {
          buildingId: b.id, unitId: unit.id, type: "MONTHLY", description: "Cuota",
          amount: 1000, dueDate: today, period,
        },
      },
      S,
      "Mutation",
    ),
    "createCharge",
  );
  await must(
    call("admin-resolver", "createAnnouncement", { input: { buildingId: b.id, title: "Aviso", body: "Hola" } }, S, "Mutation"),
    "createAnnouncement",
  );
  return { id: b.id, tower, unit, resident, pkg, amenity, pass, charge };
}

before(async () => {
  fx.A = await makeBuilding("A");
  fx.B = await makeBuilding("B");

  who.guardA = { sub: `iso-guard-a-${RUN}`, groups: ["guardias"], buildingId: fx.A.id };
  who.residentA = {
    sub: `iso-res-a-${RUN}`, groups: ["residentes"], buildingId: fx.A.id, residentId: fx.A.resident.id,
  };

  // adminA administers A only (membership item, same shape addBuildingAdmin writes).
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `BLDG#${fx.A.id}`, SK: `ADMIN#${who.adminA.sub}`, entityType: "BUILDING_ADMIN",
        buildingId: fx.A.id, userId: who.adminA.sub, email: `iso-${RUN}@example.com`, fullName: "Admin A",
        createdAt: new Date().toISOString(), createdBy: "isolation-test",
        gsi1pk: `ADMINUSER#${who.adminA.sub}`, gsi1sk: `BLDG#${fx.A.id}`,
      },
    }),
  );

  // A report filed by resident B (to check residents can't list it).
  await must(
    call(
      "admin-resolver",
      "createReport",
      { input: { buildingId: fx.B.id, residentId: fx.B.resident.id, category: "OTRO", description: "Fuga" } },
      { sub: `iso-res-b-${RUN}`, groups: ["residentes"], buildingId: fx.B.id, residentId: fx.B.resident.id },
      "Mutation",
    ),
    "createReport B",
  );
});

after(async () => {
  for (const b of [fx.A, fx.B]) {
    if (!b?.id) continue;
    let start;
    do {
      const r = await ddb.send(
        new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { ":pk": `BLDG#${b.id}` },
          ProjectionExpression: "PK, SK",
          ExclusiveStartKey: start,
        }),
      );
      const keys = r.Items || [];
      for (let i = 0; i < keys.length; i += 25) {
        await ddb.send(
          new BatchWriteCommand({
            RequestItems: { [TABLE]: keys.slice(i, i + 25).map((k) => ({ DeleteRequest: { Key: k } })) },
          }),
        );
      }
      start = r.LastEvaluatedKey;
    } while (start);
  }
  for (const u of cognitoUsers) {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: POOL, Username: u })).catch(() => {});
  }
});

// ─── Deny by default ────────────────────────────────────────────────────────

test("a field without a policy is rejected", async () => {
  for (const fn of ["admin-resolver", "packages-resolver", "finance-resolver", "amenities-resolver"]) {
    assertDenied(await call(fn, "notARealField", {}, who.superadmin), fn);
  }
});

test("anonymous callers can't use signed-in operations", async () => {
  assertDenied(await call("admin-resolver", "listTowers", { buildingId: fx.A.id }, null), "listTowers");
  assertDenied(await call("packages-resolver", "listMyPackages", { residentId: fx.A.resident.id }, null), "listMyPackages");
});

// ─── Residents ──────────────────────────────────────────────────────────────

test("resident A cannot read building B", async () => {
  const R = who.residentA;
  const B = fx.B;
  const cases = [
    ["admin-resolver", "getBuilding", { id: B.id }],
    ["admin-resolver", "listTowers", { buildingId: B.id }],
    ["admin-resolver", "listUnits", { buildingId: B.id }],
    ["admin-resolver", "listAnnouncements", { buildingId: B.id }],
    ["admin-resolver", "listDocuments", { buildingId: B.id }],
    ["packages-resolver", "getPackage", { buildingId: B.id, packageId: B.pkg.id }],
    ["finance-resolver", "getFinanceConfig", { buildingId: B.id }],
    ["finance-resolver", "getUnitBalance", { buildingId: B.id, unitId: B.unit.id }],
    ["finance-resolver", "listUnitCharges", { unitId: B.unit.id }],
    ["finance-resolver", "listUnitPayments", { unitId: B.unit.id }],
    ["amenities-resolver", "listAmenities", { buildingId: B.id }],
    ["amenities-resolver", "getAmenityAvailability", { buildingId: B.id, amenityId: B.amenity.id, date: today }],
    ["operations-resolver", "listServiceSchedules", { buildingId: B.id }],
    ["assemblies-resolver", "listAssemblies", { buildingId: B.id }],
  ];
  for (const [fn, field, args] of cases) assertDenied(await call(fn, field, args, R), `${fn}.${field}`);

  assertDenied(
    await call(
      "amenities-resolver",
      "createReservation",
      { input: { buildingId: B.id, amenityId: B.amenity.id, residentId: B.resident.id, date: today, startTime: "23:00" } },
      R,
      "Mutation",
    ),
    "createReservation in B",
  );
});

test("resident A cannot act as staff, even in building A", async () => {
  const R = who.residentA;
  const A = fx.A;
  for (const [fn, field, args] of [
    ["packages-resolver", "listPackagesByStatus", { buildingId: A.id, status: "RECIBIDO" }],
    ["admin-resolver", "listResidents", { buildingId: A.id }],
    ["admin-resolver", "listReports", { buildingId: A.id }],
    ["finance-resolver", "listCharges", { buildingId: A.id, period }],
    ["visitors-resolver", "listActiveVisits", { buildingId: A.id }],
    ["get-upload-url", "getUploadUrl", { input: { buildingId: A.id, fileExtension: "jpg", purpose: "label" } }],
  ]) {
    assertDenied(await call(fn, field, args, R), `${fn}.${field}`);
  }
});

test("resident A only ever gets their own records, whatever ids they send", async () => {
  const R = who.residentA;
  const mine = await must(call("packages-resolver", "listMyPackages", { residentId: fx.B.resident.id }, R), "listMyPackages");
  assert.ok(mine.items.every((p) => p.buildingId === fx.A.id), "listMyPackages leaked another building");
  assert.ok(mine.items.some((p) => p.id === fx.A.pkg.id), "listMyPackages should return A's package");

  const reports = await must(call("admin-resolver", "listMyReports", { residentId: fx.B.resident.id }, R), "listMyReports");
  assert.ok(reports.items.every((x) => x.buildingId === fx.A.id), "listMyReports leaked another building");

  const buildings = await must(call("admin-resolver", "listBuildings", {}, R), "listBuildings");
  assert.deepEqual(buildings.items.map((b) => b.id), [fx.A.id]);

  // Own data still works (positive controls).
  await must(call("packages-resolver", "getPackage", { buildingId: fx.A.id, packageId: fx.A.pkg.id }, R), "getPackage A");
  await must(call("finance-resolver", "listUnitCharges", { unitId: fx.A.unit.id }, R), "listUnitCharges A");
  await must(call("finance-resolver", "getUnitBalance", { buildingId: fx.A.id, unitId: fx.A.unit.id }, R), "getUnitBalance A");
});

test("resident A cannot subscribe to someone else's packages", async () => {
  assertDenied(
    await call("packages-resolver", "onMyPackageUpdated", { residentId: fx.B.resident.id }, who.residentA, "Subscription"),
    "onMyPackageUpdated B",
  );
  assertDenied(
    await call("packages-resolver", "onPackageRegistered", { buildingId: fx.A.id }, who.residentA, "Subscription"),
    "onPackageRegistered as resident",
  );
  assertAllowed(
    await call("packages-resolver", "onMyPackageUpdated", { residentId: fx.A.resident.id }, who.residentA, "Subscription"),
    "onMyPackageUpdated own",
  );
});

// ─── Guards ─────────────────────────────────────────────────────────────────

test("guard A cannot reach building B", async () => {
  const G = who.guardA;
  const B = fx.B;
  for (const [fn, field, args, parent] of [
    ["packages-resolver", "listPackagesByStatus", { buildingId: B.id, status: "RECIBIDO" }],
    ["packages-resolver", "pendingPickupSnapshot", { buildingId: B.id }],
    ["admin-resolver", "listResidents", { buildingId: B.id }],
    ["admin-resolver", "searchResidents", { buildingId: B.id, query: "Residente" }],
    ["visitors-resolver", "listActiveVisits", { buildingId: B.id }],
    ["visitors-resolver", "verifyVisitPass", { token: B.pass.passToken }],
    ["get-upload-url", "getUploadUrl", { input: { buildingId: B.id, fileExtension: "jpg", purpose: "label" } }, "Mutation"],
    ["process-label", "processLabel", { input: { s3Key: `label/${B.id}/x.jpg` } }, "Mutation"],
    ["packages-resolver", "onPackageRegistered", { buildingId: B.id }, "Subscription"],
  ]) {
    assertDenied(await call(fn, field, args, G, parent), `${fn}.${field}`);
  }
});

test("guard A's pickup-code lookup never returns another building's package", async () => {
  const G = who.guardA;
  const codeB = (await must(
    call("packages-resolver", "getPackage", { buildingId: fx.B.id, packageId: fx.B.pkg.id }, who.superadmin),
    "read B code",
  )).pickupCode;
  const r = await must(call("packages-resolver", "verifyPickupCode", { code: codeB }, G), "verifyPickupCode B");
  assert.ok(!r || r.buildingId === fx.A.id, "verifyPickupCode returned a package from building B");

  const codeA = (await must(
    call("packages-resolver", "getPackage", { buildingId: fx.A.id, packageId: fx.A.pkg.id }, who.superadmin),
    "read A code",
  )).pickupCode;
  const own = await must(call("packages-resolver", "verifyPickupCode", { code: codeA }, G), "verifyPickupCode A");
  assert.equal(own?.id, fx.A.pkg.id);
});

test("guard A cannot use admin operations, and a guard without a building gets nothing", async () => {
  assertDenied(await call("finance-resolver", "listCharges", { buildingId: fx.A.id, period }, who.guardA), "listCharges");
  assertDenied(await call("admin-resolver", "createTower", { input: { buildingId: fx.A.id, name: "X" } }, who.guardA, "Mutation"), "createTower");
  assertDenied(
    await call("packages-resolver", "listPackagesByStatus", { buildingId: fx.A.id, status: "RECIBIDO" }, who.guardNoBuilding),
    "guard without building",
  );
  // Positive control.
  await must(call("packages-resolver", "listPackagesByStatus", { buildingId: fx.A.id, status: "RECIBIDO" }, who.guardA), "guard A own");
});

// ─── Admins ─────────────────────────────────────────────────────────────────

test("admin of A cannot read or change building B", async () => {
  const M = who.adminA;
  const B = fx.B;
  for (const [fn, field, args, parent] of [
    ["admin-resolver", "getBuilding", { id: B.id }],
    ["admin-resolver", "listResidents", { buildingId: B.id }],
    ["admin-resolver", "listReports", { buildingId: B.id }],
    ["admin-resolver", "listGuards", { buildingId: B.id }],
    ["admin-resolver", "listBuildingAdmins", { buildingId: B.id }],
    ["admin-resolver", "updateBuilding", { input: { id: B.id, name: "Hackeado" } }, "Mutation"],
    ["admin-resolver", "createTower", { input: { buildingId: B.id, name: "X" } }, "Mutation"],
    ["admin-resolver", "deleteResident", { buildingId: B.id, residentId: B.resident.id }, "Mutation"],
    ["admin-resolver", "createAnnouncement", { input: { buildingId: B.id, title: "x", body: "x" } }, "Mutation"],
    ["admin-resolver", "addBuildingAdmin", { input: { buildingId: B.id, email: "x@example.com", fullName: "Intruso" } }, "Mutation"],
    ["finance-resolver", "listCharges", { buildingId: B.id, period }],
    ["finance-resolver", "listBalances", { buildingId: B.id }],
    ["finance-resolver", "getFinanceSummary", { buildingId: B.id, period }],
    ["finance-resolver", "listUnitCharges", { unitId: B.unit.id }],
    ["finance-resolver", "setFinanceConfig", { input: { buildingId: B.id, monthlyFee: 1 } }, "Mutation"],
    ["finance-resolver", "setChargeStatus", { input: { buildingId: B.id, chargeId: B.charge.id, status: "PAID" } }, "Mutation"],
    ["packages-resolver", "listPackagesByStatus", { buildingId: B.id, status: "RECIBIDO" }],
    ["amenities-resolver", "listReservations", { buildingId: B.id, fromDate: today, toDate: today }],
    ["amenities-resolver", "deleteAmenity", { buildingId: B.id, amenityId: B.amenity.id }, "Mutation"],
    ["visitors-resolver", "listExpectedVisits", { buildingId: B.id }],
    ["operations-resolver", "saveShift", { input: { buildingId: B.id } }, "Mutation"],
    ["assemblies-resolver", "listUnitOwnership", { buildingId: B.id }],
  ]) {
    assertDenied(await call(fn, field, args, M, parent), `${fn}.${field}`);
  }
});

test("admin of A only sees A, and only UrbantIA creates buildings", async () => {
  const list = await must(call("admin-resolver", "listBuildings", {}, who.adminA), "listBuildings adminA");
  assert.deepEqual(list.items.map((b) => b.id), [fx.A.id]);
  assertDenied(
    await call("admin-resolver", "createBuilding", { input: { name: "x", address: "x" } }, who.adminA, "Mutation"),
    "createBuilding as admin",
  );
  // Positive controls.
  await must(call("admin-resolver", "listResidents", { buildingId: fx.A.id }, who.adminA), "listResidents A");
  await must(call("finance-resolver", "listCharges", { buildingId: fx.A.id, period }, who.adminA), "listCharges A");
});

test("an admin with no memberships sees nothing", async () => {
  const list = await must(call("admin-resolver", "listBuildings", {}, who.adminNone), "listBuildings");
  assert.equal(list.items.length, 0);
  assertDenied(await call("admin-resolver", "listResidents", { buildingId: fx.A.id }, who.adminNone), "listResidents");
});

test("UrbantIA superadmin reaches every building", async () => {
  await must(call("admin-resolver", "listResidents", { buildingId: fx.B.id }, who.superadmin), "superadmin B");
  const list = await must(call("admin-resolver", "listBuildings", {}, who.superadmin), "listBuildings");
  const ids = list.items.map((b) => b.id);
  assert.ok(ids.includes(fx.A.id) && ids.includes(fx.B.id));
});

// ─── Cognito: users can't rewrite their tenant or self-register ─────────────

test("a signed-in user cannot change their own building or resident id, and sign-up is closed", async () => {
  const username = `iso-${RUN}@example.com`;
  const password = `Iso-${randomUUID()}A1`;
  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: POOL,
      Username: username,
      MessageAction: "SUPPRESS", // no email
      UserAttributes: [
        { Name: "email", Value: username },
        { Name: "email_verified", Value: "true" },
        { Name: "custom:buildingId", Value: fx.A.id },
        { Name: "custom:residentId", Value: fx.A.resident.id },
      ],
    }),
  );
  cognitoUsers.push(username);
  await cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: POOL, Username: username, Password: password, Permanent: true }));
  await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: POOL, Username: username, GroupName: "residentes" }));

  const auth = await cognito.send(
    new InitiateAuthCommand({
      ClientId: CLIENT,
      AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
  );
  const accessToken = auth.AuthenticationResult?.AccessToken;
  assert.ok(accessToken, "could not sign in the test user");

  for (const attr of ["custom:residentId", "custom:buildingId"]) {
    await assert.rejects(
      cognito.send(
        new UpdateUserAttributesCommand({
          AccessToken: accessToken,
          UserAttributes: [{ Name: attr, Value: attr === "custom:residentId" ? fx.B.resident.id : fx.B.id }],
        }),
      ),
      (e) => ["NotAuthorizedException", "InvalidParameterException"].includes(e.name),
      `${attr} must not be writable by the user`,
    );
  }

  await assert.rejects(
    cognito.send(
      new SignUpCommand({
        ClientId: CLIENT,
        Username: `iso-signup-${RUN}@example.com`,
        Password: password,
        UserAttributes: [
          { Name: "email", Value: `iso-signup-${RUN}@example.com` },
          { Name: "custom:buildingId", Value: fx.B.id },
        ],
      }),
    ),
    (e) => e.name === "NotAuthorizedException",
    "self sign-up must be disabled",
  );
});
