/**
 * UrbantIA — admin-resolver Lambda Handler
 *
 * Multi-resolver: handles all admin CRUD operations and resident management.
 *
 * Fields handled:
 *   Query.getBuilding, Query.listBuildings
 *   Query.listTowers, Query.listUnits
 *   Query.listResidents, Query.searchResidents
 *   Mutation.createBuilding, Mutation.updateBuilding, Mutation.deleteBuilding
 *   Mutation.createTower, Mutation.deleteTower
 *   Mutation.createUnit, Mutation.deleteUnit
 *   Mutation.createResident, Mutation.updateResident, Mutation.deleteResident
 */
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  AdminAddUserToGroupCommand,
  ListUsersInGroupCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { requireStaff, listBuildingResidents, activeAccountKeys, isActiveIn } from "../shared/accounts.js";
import {
  authorize,
  caller,
  adminBuildingIds,
  requireAdminOf,
  requireResidentCaller,
  clearMembershipCache,
  ADMIN_SK,
  ADMIN_SK_PREFIX,
  ADMIN_GSI1PK,
  GROUP,
  type Policy,
} from "../shared/authz.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, BUCKET_NAME, PK, SK, GSI1, GSI_NAMES } from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  BuildingItem,
  TowerItem,
  UnitItem,
  ResidentItem,
  AnnouncementItem,
  ReportItem,
  DocumentItem,
  CreateBuildingInput,
  UpdateBuildingInput,
  CreateTowerInput,
  CreateUnitInput,
  CreateResidentInput,
  UpdateResidentInput,
} from "../shared/types.js";
import { ReportStatus } from "../shared/types.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { generateId, now, normalizeName } from "../shared/utils.js";
import { MODULES, planOf, isModule, forgetPlan, type BuildingPlan } from "../shared/modules.js";

import { unlinkResident } from "../shared/alexa-links.js";
import { withErrorLog } from "../shared/errlog.js";
import { changeLoginEmail, cognito, GROUP_GUARDS, GROUP_RESIDENTS, USER_POOL_ID, inviteResident, provisionUser, residentLogin } from "./users.js";
import { importUnits, sendPendingInvitations, type ImportUnitsInput } from "./import.js";
const s3 = new S3Client({});
const sns = new SNSClient({});

// Who may call each field (deny by default — see shared/authz.ts).
export const POLICY: Policy = {
  // Own data, resolved from the token inside the handler.
  getMyProfile: "authenticated",
  listBuildings: "authenticated", // filtered to the caller's buildings
  listMyHousehold: "resident",
  addHouseholdMember: "resident",
  removeHouseholdMember: "resident",
  deleteMyAccount: "resident",
  registerPushToken: "resident",
  createReport: { rule: "resident", module: "COMMUNITY" },
  getReportUploadUrl: { rule: "resident", module: "COMMUNITY" },
  listMyReports: { rule: "resident", module: "COMMUNITY" },

  // Readable by anyone who belongs to the building.
  getBuilding: { rule: "member", building: (a) => a?.id },
  listTowers: "member",
  listUnits: "member",
  listAnnouncements: { rule: "member", module: "COMMUNITY" },
  listDocuments: "member",
  getDocumentUrl: "member",

  // Guard booth + administration.
  listResidents: "staff",
  searchResidents: "staff",
  listGuardNames: "staff",

  // Administration of the building.
  updateBuilding: { rule: "admin", building: (a) => a?.input?.id },
  createTower: "admin",
  deleteTower: "admin",
  createUnit: "admin",
  deleteUnit: "admin",
  createResident: "admin",
  updateResident: "admin",
  deleteResident: "admin",
  resendInvitation: "admin",
  createGuard: "admin",
  listGuards: "admin",
  deleteGuard: "authenticated", // handler: admin of the guard's building
  createAnnouncement: { rule: "admin", module: "COMMUNITY" },
  deleteAnnouncement: { rule: "admin", module: "COMMUNITY" },
  listReports: { rule: "admin", module: "COMMUNITY" },
  setReportStatus: { rule: "admin", module: "COMMUNITY" },
  createDocument: "admin",
  deleteDocument: "admin",
  listBuildingAdmins: "admin",
  addBuildingAdmin: "admin",
  removeBuildingAdmin: "admin",

  // Onboarding a new client: UrbantIA only.
  createBuilding: "superadmin",
  setBuildingPlan: { rule: "superadmin" },
  deleteBuilding: "superadmin",
  importUnits: "superadmin",
  sendPendingInvitations: "superadmin",
};

const run = async (event: AppSyncResolverEvent<any>) => {
  const field = event.info.fieldName;

  await authorize(event, POLICY);

  switch (field) {
    // ─── Queries ──────────────────────────────────────────────────────
    case "getMyProfile":
      return getMyProfile(event);
    case "getBuilding":
      return getBuilding(event);
    case "listBuildings":
      return listBuildings(event);
    case "listTowers":
      return listTowers(event);
    case "listUnits":
      return listUnits(event);
    // Resident directory (names, contact, household): guards and admins only;
    // a guard only for their own building.
    case "listResidents":
      await requireStaff(event, (event.arguments as { buildingId: string }).buildingId);
      return listResidents(event);
    case "searchResidents":
      await requireStaff(event, (event.arguments as { buildingId: string }).buildingId);
      return searchResidents(event);
    case "listMyHousehold":
      return listMyHousehold(event);
    case "addHouseholdMember":
      return addHouseholdMember(event);
    case "removeHouseholdMember":
      return removeHouseholdMember(event);
    case "deleteMyAccount":
      return deleteMyAccount(event);

    // ─── Building Mutations ──────────────────────────────────────────
    case "createBuilding":
      return createBuilding(event);
    case "updateBuilding":
      return updateBuilding(event);
    case "deleteBuilding":
      return deleteBuilding(event);
    case "setBuildingPlan":
      return setBuildingPlan(event);
    case "importUnits":
      return importUnits((event.arguments as { input: ImportUnitsInput }).input);
    case "sendPendingInvitations": {
      const a = event.arguments as { buildingId: string; limit?: number };
      return sendPendingInvitations(a.buildingId, a.limit);
    }

    // ─── Tower Mutations ─────────────────────────────────────────────
    case "createTower":
      return createTower(event);
    case "deleteTower":
      return deleteTower(event);

    // ─── Unit Mutations ──────────────────────────────────────────────
    case "createUnit":
      return createUnit(event);
    case "deleteUnit":
      return deleteUnit(event);

    // ─── Resident Mutations ──────────────────────────────────────────
    case "createResident":
      return createResident(event);
    case "updateResident":
      return updateResident(event);
    case "deleteResident":
      return deleteResident(event);
    case "resendInvitation":
      return resendInvitation(event);
    case "registerPushToken":
      return registerPushToken(
        event as AppSyncResolverEvent<{
          residentId: string;
          buildingId: string;
          pushToken: string;
        }>,
      );

    // ─── Guard (Cognito-only staff users) ────────────────────────────
    case "createGuard":
      return createGuard(event as AppSyncResolverEvent<{ input: CreateGuardInput }>);
    case "listGuards":
      return listGuards(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "listGuardNames": {
      // Guards of the building may read just the names (autocomplete).
      const b = (event.arguments as { buildingId: string }).buildingId;
      await requireStaff(event, b);
      // Roster = guard shifts (real people; several may share one phone/account)
      // + Cognito guard accounts. Shift names come first: they are the people.
      const [{ items }, shifts] = await Promise.all([
        listGuards({ ...event, arguments: { buildingId: b } } as AppSyncResolverEvent<{ buildingId: string }>),
        docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": PK.building(b), ":sk": SK.shiftPrefix },
        })),
      ]);
      const roster = ((shifts.Items || []) as Array<{ role?: string; personName?: string }>)
        .filter((s) => s.role === "GUARD" && s.personName).map((s) => s.personName!.trim()).sort();
      const accounts = items.map((g) => g.fullName).filter((n) => n && !n.includes("@")).sort();
      return [...new Set([...roster, ...(roster.length ? [] : accounts)])];
    }
    case "deleteGuard":
      return deleteGuard(event as AppSyncResolverEvent<{ username: string }>);

    // ─── Building administrators (memberships) ───────────────────────
    case "listBuildingAdmins":
      return listBuildingAdmins(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "addBuildingAdmin":
      return addBuildingAdmin(
        event as AppSyncResolverEvent<{ input: { buildingId: string; email: string; fullName: string } }>,
      );
    case "removeBuildingAdmin":
      return removeBuildingAdmin(event as AppSyncResolverEvent<{ buildingId: string; userId: string }>);

    // ─── Community: announcements ────────────────────────────────────
    case "listAnnouncements":
      return listAnnouncements(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "createAnnouncement":
      return createAnnouncement(
        event as AppSyncResolverEvent<{ input: { buildingId: string; title: string; body: string } }>,
      );
    case "deleteAnnouncement":
      return deleteAnnouncement(
        event as AppSyncResolverEvent<{ buildingId: string; announcementId: string }>,
      );

    // ─── Community: reports / incidencias ────────────────────────────
    case "createReport":
      return createReport(
        event as AppSyncResolverEvent<{
          input: { buildingId: string; residentId: string; category: string; description: string };
        }>,
      );
    case "getReportUploadUrl":
      return getReportUploadUrl(event as AppSyncResolverEvent<{ fileExtension: string }>);
    case "listReports":
      return listReports(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "listMyReports":
      return listMyReports(event as AppSyncResolverEvent<{ residentId: string }>);
    case "setReportStatus":
      return setReportStatus(
        event as AppSyncResolverEvent<{ buildingId: string; reportId: string; status: ReportStatus }>,
      );

    // ─── Community: documents ────────────────────────────────────────
    case "listDocuments":
      return listDocuments(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "getDocumentUrl":
      return getDocumentUrl(
        event as AppSyncResolverEvent<{ buildingId: string; documentId: string }>,
      );
    case "createDocument":
      return createDocument(
        event as AppSyncResolverEvent<{
          input: { buildingId: string; title: string; fileExtension: string };
        }>,
      );
    case "deleteDocument":
      return deleteDocument(
        event as AppSyncResolverEvent<{ buildingId: string; documentId: string }>,
      );

    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// BUILDING
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The signed-in resident's own profile (unit, tower, building name), resolved
 * from their Cognito claims — never from client-sent ids.
 */
async function getMyProfile(event: AppSyncResolverEvent) {
  const claims = (event.identity?.claims || {}) as Record<string, unknown>;
  const buildingId = typeof claims["custom:buildingId"] === "string" ? (claims["custom:buildingId"] as string) : "";
  const residentId = typeof claims["custom:residentId"] === "string" ? (claims["custom:residentId"] as string) : "";
  if (!buildingId || !residentId) return null;
  const [r, b] = await Promise.all([
    docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } })),
    docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.meta } })),
  ]);
  const res = r.Item as ResidentItem | undefined;
  if (!res) return null;
  return {
    id: res.id,
    buildingId,
    buildingName: (b.Item as BuildingItem | undefined)?.name ?? null,
    modules: planOf(b.Item as BuildingItem | undefined).modules,
    towerId: res.towerId,
    towerName: res.towerName ?? null,
    unitId: res.unitId,
    unitNumber: res.unitNumber ?? null,
    fullName: res.fullName,
    email: res.email ?? null,
    phone: res.phone ?? null,
  };
}

/** Building as the API returns it, plan included (no plan stored = everything). */
function toBuilding(b: BuildingItem) {
  return { id: b.id, name: b.name, address: b.address, createdAt: b.createdAt, updatedAt: b.updatedAt, plan: planOf(b) };
}

async function getBuilding(event: AppSyncResolverEvent<{ id: string }>) {
  const { id } = event.arguments;
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(id), SK: SK.meta },
    }),
  );
  if (!result.Item) return null;
  return toBuilding(result.Item as BuildingItem);
}

async function listBuildings(
  event: AppSyncResolverEvent<{ limit?: number; nextToken?: string }>,
) {
  const { limit = 50 } = event.arguments;
  const c = caller(event);
  const out = toBuilding;

  // Everyone except UrbantIA staff sees only their own buildings.
  if (!c.isSuperAdmin) {
    const ids = new Set<string>();
    if (c.isAdmin) for (const id of await adminBuildingIds(c.sub)) ids.add(id);
    if ((c.isGuard || c.isResident) && c.buildingId) ids.add(c.buildingId);
    const got = await Promise.all(
      [...ids].map((id) =>
        docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(id), SK: SK.meta } })),
      ),
    );
    const items = got
      .map((g) => g.Item as BuildingItem | undefined)
      .filter((b): b is BuildingItem => !!b)
      .sort((a, b) => (a.name || "").localeCompare(b.name || "", "es"))
      .map(out);
    return { items, nextToken: null };
  }

  // Scan the whole table for building META records. DynamoDB applies `Limit`
  // BEFORE the filter, so a limited scan silently drops buildings once the
  // table grows — always page through to the end. OK for MVP (<100 buildings);
  // move to a GSI on entityType before the table gets large.
  const { ScanCommand } = await import("@aws-sdk/lib-dynamodb");
  const found: BuildingItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression: "entityType = :et AND SK = :meta",
        ExpressionAttributeValues: { ":et": "BUILDING", ":meta": SK.meta },
        ExclusiveStartKey: start,
      }),
    );
    found.push(...((page.Items as BuildingItem[]) || []));
    start = page.LastEvaluatedKey;
  } while (start);

  return {
    items: found
      .sort((a, b) => (a.name || "").localeCompare(b.name || "", "es"))
      .slice(0, Math.max(limit, 1000))
      .map(out),
    nextToken: null,
  };
}

async function createBuilding(
  event: AppSyncResolverEvent<{ input: CreateBuildingInput }>,
) {
  const { input } = event.arguments;
  const id = generateId();
  const createdAt = now();

  const item: BuildingItem = {
    PK: PK.building(id),
    SK: SK.meta,
    entityType: "BUILDING",
    id,
    name: input.name,
    address: input.address,
    createdAt,
    updatedAt: createdAt,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return toBuilding(item);
}

async function updateBuilding(
  event: AppSyncResolverEvent<{ input: UpdateBuildingInput }>,
) {
  const { input } = event.arguments;
  const updates: string[] = ["updatedAt = :updatedAt"];
  const values: Record<string, unknown> = { ":updatedAt": now() };

  if (input.name !== undefined) {
    updates.push("#name = :name");
    values[":name"] = input.name;
  }
  if (input.address !== undefined) {
    updates.push("address = :address");
    values[":address"] = input.address;
  }

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(input.id), SK: SK.meta },
      UpdateExpression: `SET ${updates.join(", ")}`,
      ExpressionAttributeNames: input.name !== undefined ? { "#name": "name" } : undefined,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    }),
  );

  return toBuilding(result.Attributes as BuildingItem);
}

/** UrbantIA sets what the building contracted: modules, casetas, admin seats. */
async function setBuildingPlan(
  event: AppSyncResolverEvent<{
    input: { buildingId: string; modules: string[]; guardStations?: number | null; adminSeats?: number | null };
  }>,
) {
  const { buildingId, modules, guardStations, adminSeats } = event.arguments.input;
  const bad = (modules || []).filter((m) => !isModule(m));
  if (bad.length) throw new ValidationError(`Módulo desconocido: ${bad.join(", ")}`);
  const int = (v: unknown, label: string, min: number) => {
    if (v === null || v === undefined) return null;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > 500) throw new ValidationError(`${label} no es válido.`);
    return v as number;
  };
  const plan: BuildingPlan = {
    modules: MODULES.filter((m) => modules.includes(m)),
    guardStations: int(guardStations, "Número de casetas", 1) ?? 1,
    adminSeats: int(adminSeats, "Número de administradores", 1),
  };
  if (plan.adminSeats !== null) {
    const current = (await listAdminMembers(buildingId)).length;
    if (current > plan.adminSeats) {
      throw new ValidationError(
        `El edificio ya tiene ${current} administradores. Quita ${current - plan.adminSeats} antes de bajar el plan a ${plan.adminSeats}.`,
      );
    }
  }
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.meta },
      UpdateExpression: "SET #p = :p, updatedAt = :u",
      ExpressionAttributeNames: { "#p": "plan" },
      ExpressionAttributeValues: { ":p": plan, ":u": now() },
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    }),
  );
  forgetPlan(buildingId);
  console.log(JSON.stringify({ event: "plan_changed", buildingId, by: caller(event).sub, plan }));
  return toBuilding(r.Attributes as BuildingItem);
}

/** Admin membership items of a building. */
async function listAdminMembers(buildingId: string): Promise<AdminMemberItem[]> {
  const out: AdminMemberItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": ADMIN_SK_PREFIX },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as AdminMemberItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

async function deleteBuilding(event: AppSyncResolverEvent<{ id: string }>) {
  const { id } = event.arguments;
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(id), SK: SK.meta },
      ConditionExpression: "attribute_exists(PK)",
    }),
  );
  return id;
}

// ═══════════════════════════════════════════════════════════════════════════
// TOWER
// ═══════════════════════════════════════════════════════════════════════════

async function listTowers(
  event: AppSyncResolverEvent<{ buildingId: string; limit?: number; nextToken?: string }>,
) {
  const { buildingId, limit = 50, nextToken } = event.arguments;
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": PK.building(buildingId),
        ":sk": "TWR#",
      },
      Limit: limit,
      ...(nextToken
        ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
        : {}),
    }),
  );

  return {
    items: (result.Items as TowerItem[]).map((t) => ({
      id: t.id, buildingId: t.buildingId, name: t.name, createdAt: t.createdAt,
    })),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
      : null,
  };
}

async function createTower(
  event: AppSyncResolverEvent<{ input: CreateTowerInput }>,
) {
  const { input } = event.arguments;
  const id = generateId();
  const createdAt = now();

  const item: TowerItem = {
    PK: PK.building(input.buildingId),
    SK: SK.tower(id),
    entityType: "TOWER",
    id,
    buildingId: input.buildingId,
    name: input.name,
    createdAt,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return { id, buildingId: input.buildingId, name: input.name, createdAt };
}

async function deleteTower(
  event: AppSyncResolverEvent<{ buildingId: string; towerId: string }>,
) {
  const { buildingId, towerId } = event.arguments;
  const units = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `TWR#${towerId}`, ":sk": "UNIT#" },
      Limit: 1,
    }),
  );
  if (units.Items?.length) throw new ValidationError("La torre todavía tiene departamentos.");
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.tower(towerId) },
    }),
  );
  return towerId;
}

// ═══════════════════════════════════════════════════════════════════════════
// UNIT
// ═══════════════════════════════════════════════════════════════════════════

async function listUnits(
  event: AppSyncResolverEvent<{
    buildingId: string;
    towerId?: string;
    limit?: number;
    nextToken?: string;
  }>,
) {
  const { buildingId, towerId, limit = 100, nextToken } = event.arguments;
  // What each apartment pays is for the administration only.
  const c = caller(event);
  const fees = c.isAdmin || c.isSuperAdmin;

  // If towerId is provided, query GSI1 for units in that tower
  if (towerId) {
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: "GSI1",
        KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
        ExpressionAttributeValues: {
          ":pk": `TWR#${towerId}`,
          ":sk": "UNIT#",
        },
        Limit: limit,
        ...(nextToken
          ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
          : {}),
      }),
    );
    return {
      items: (result.Items as UnitItem[]).map((u) => ({
        id: u.id, buildingId: u.buildingId, towerId: u.towerId, number: u.number,
        towerName: u.towerName, createdAt: u.createdAt,
        ...(fees ? { monthlyFee: u.monthlyFee ?? null } : {}),
      })),
      nextToken: result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
        : null,
    };
  }

  // Otherwise, query the main table for all units in the building
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": PK.building(buildingId),
        ":sk": "UNIT#",
      },
      Limit: limit,
      ...(nextToken
        ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
        : {}),
    }),
  );

  return {
    items: (result.Items as UnitItem[]).map((u) => ({
      id: u.id, buildingId: u.buildingId, towerId: u.towerId, number: u.number,
      towerName: u.towerName, createdAt: u.createdAt,
        ...(fees ? { monthlyFee: u.monthlyFee ?? null } : {}),
    })),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
      : null,
  };
}

async function createUnit(
  event: AppSyncResolverEvent<{ input: CreateUnitInput }>,
) {
  const { input } = event.arguments;
  const id = generateId();
  const createdAt = now();

  // Look up tower name for denormalization
  const towerResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(input.buildingId), SK: SK.tower(input.towerId) },
    }),
  );
  const towerName = (towerResult.Item as TowerItem | undefined)?.name;

  const gsi1Keys = GSI1.unitByTower(input.towerId, id);

  const item: UnitItem = {
    PK: PK.building(input.buildingId),
    SK: SK.unit(id),
    ...gsi1Keys,
    entityType: "UNIT",
    id,
    buildingId: input.buildingId,
    towerId: input.towerId,
    number: input.number,
    towerName,
    createdAt,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return { id, buildingId: input.buildingId, towerId: input.towerId, number: input.number, towerName, createdAt };
}

async function deleteUnit(
  event: AppSyncResolverEvent<{ buildingId: string; unitId: string }>,
) {
  const { buildingId, unitId } = event.arguments;
  if ((await listBuildingResidents(buildingId)).some((r) => r.unitId === unitId)) {
    throw new ValidationError("El departamento todavía tiene residentes.");
  }
  const bal = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.balance(unitId) } }));
  if (bal.Item?.balance) throw new ValidationError("El departamento todavía tiene saldo.");
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.unit(unitId) },
    }),
  );
  return unitId;
}

// ═══════════════════════════════════════════════════════════════════════════
// RESIDENT
// ═══════════════════════════════════════════════════════════════════════════

async function listResidents(
  event: AppSyncResolverEvent<{ buildingId: string; limit?: number; nextToken?: string }>,
) {
  const { buildingId, limit = 50, nextToken } = event.arguments;
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": PK.building(buildingId),
        ":sk": "RES#",
      },
      Limit: limit,
      ...(nextToken
        ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
        : {}),
    }),
  );

  const household = await householdByResident(buildingId);
  // App status only when asked for (one ListUsers sweep of the pool).
  const wantsStatus = (event.info.selectionSetList || []).some((f) => f.endsWith("appStatus"));
  const active = wantsStatus ? await activeAccountKeys() : null;
  return {
    items: (result.Items as ResidentItem[]).map((r) => ({
      ...residentToGraphQL(r),
      householdNames: household.get(r.id) ?? [],
      // PUSH: gets notifications · ACCOUNT: signed in but no push (sees the
      // code only if they open the app) · INVITED: invitation sent, never
      // signed in (packages are handed over with a signature) · CREATED: account
      // ready, invitation not sent yet · NONE: no email.
      ...(active
        ? {
            appStatus: r.invitePending
              ? "CREATED"
              : r.pushToken
              ? "PUSH"
              : isActiveIn(active, r)
                ? "ACCOUNT"
                : r.email || r.cognitoUserId
                  ? "INVITED"
                  : "NONE",
          }
        : {}),
    })),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
      : null,
  };
}

async function searchResidents(
  event: AppSyncResolverEvent<{ buildingId: string; query: string; limit?: number }>,
) {
  const { buildingId, query, limit = 10 } = event.arguments;
  const q = normalizeName(query);
  if (!q) return { items: [], nextToken: null };

  // Load every resident (the old Limit-before-filter query missed matches in
  // larger buildings) and also match the people who live with them.
  const [residents, members] = await Promise.all([
    listBuildingResidents(buildingId),
    listBuildingMembers(buildingId),
  ]);
  const household = groupMembers(members);
  const memberHit = new Set(
    members.filter((m) => m.nameNormalized.includes(q)).map((m) => m.residentId),
  );
  const items = residents
    .filter((r) => r.nameNormalized.includes(q) || memberHit.has(r.id))
    .slice(0, limit)
    .map((r) => ({ ...residentToGraphQL(r), householdNames: household.get(r.id) ?? [] }));
  return { items, nextToken: null };
}

// ═══════════════════════════════════════════════════════════════════════════
// HOUSEHOLD — people who live with a resident (partner, family, roommate…)
// ═══════════════════════════════════════════════════════════════════════════

interface MemberItem {
  PK: string;
  SK: string;
  entityType: "MEMBER";
  id: string;
  buildingId: string;
  unitId: string;
  residentId: string;
  fullName: string;
  nameNormalized: string;
  relation?: string;
  createdAt: string;
}

const MAX_MEMBERS = 10;

async function listBuildingMembers(buildingId: string): Promise<MemberItem[]> {
  const out: MemberItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "MEMBER#" },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as MemberItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

function groupMembers(members: MemberItem[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const x of members) m.set(x.residentId, [...(m.get(x.residentId) || []), x.fullName]);
  return m;
}

async function householdByResident(buildingId: string) {
  return groupMembers(await listBuildingMembers(buildingId));
}

function memberOut(m: MemberItem) {
  return {
    id: m.id,
    buildingId: m.buildingId,
    unitId: m.unitId,
    residentId: m.residentId,
    fullName: m.fullName,
    relation: m.relation ?? null,
    createdAt: m.createdAt,
  };
}

/** The signed-in resident (from token claims) and their record. */
async function currentResident(event: AppSyncResolverEvent<any>) {
  const claims = (event.identity?.claims || {}) as Record<string, unknown>;
  const buildingId = typeof claims["custom:buildingId"] === "string" ? (claims["custom:buildingId"] as string) : "";
  const residentId = typeof claims["custom:residentId"] === "string" ? (claims["custom:residentId"] as string) : "";
  if (!buildingId || !residentId) throw new Error("Unauthorized: resident account required");
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  const res = r.Item as ResidentItem | undefined;
  if (!res) throw new NotFoundError("Resident", residentId);
  return res;
}

async function listMyHousehold(event: AppSyncResolverEvent<any>) {
  const me = await currentResident(event);
  const members = await listBuildingMembers(me.buildingId);
  return members
    .filter((m) => m.residentId === me.id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(memberOut);
}

async function addHouseholdMember(
  event: AppSyncResolverEvent<{ input: { fullName: string; relation?: string } }>,
) {
  const me = await currentResident(event);
  const fullName = (event.arguments.input.fullName || "").replace(/\s+/g, " ").trim();
  if (fullName.length < 3 || fullName.length > 80 || !/[a-záéíóúñü]/i.test(fullName)) {
    throw new ValidationError("Escribe el nombre completo (como aparece en sus paquetes).");
  }
  const relation = (event.arguments.input.relation || "").trim().slice(0, 30) || undefined;
  const nameNormalized = normalizeName(fullName);

  const mine = (await listBuildingMembers(me.buildingId)).filter((m) => m.residentId === me.id);
  if (mine.length >= MAX_MEMBERS) throw new ValidationError(`Máximo ${MAX_MEMBERS} personas.`);
  if (mine.some((m) => m.nameNormalized === nameNormalized) || me.nameNormalized === nameNormalized) {
    throw new ValidationError("Esa persona ya está registrada.");
  }

  const item: MemberItem = {
    PK: PK.building(me.buildingId),
    SK: SK.member(generateId()),
    entityType: "MEMBER",
    id: "",
    buildingId: me.buildingId,
    unitId: me.unitId,
    residentId: me.id,
    fullName,
    nameNormalized,
    relation,
    createdAt: now(),
  };
  item.id = item.SK.slice("MEMBER#".length);
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return memberOut(item);
}

async function removeHouseholdMember(event: AppSyncResolverEvent<{ id: string }>) {
  const me = await currentResident(event);
  const { id } = event.arguments;
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(me.buildingId), SK: SK.member(id) },
        // Only the resident who added them can remove them.
        ConditionExpression: "residentId = :me",
        ExpressionAttributeValues: { ":me": me.id },
      }),
    );
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") throw new NotFoundError("HouseholdMember", id);
    throw e;
  }
  return id;
}

/**
 * Resident self-service account deletion (required by Apple and Google).
 * Deletes the app login and the data the app itself collected (email, push
 * token, household members). The resident's name and unit stay in the
 * building's roll, which belongs to the administration, so the guard booth
 * keeps receiving their packages without the app.
 */
async function deleteMyAccount(event: AppSyncResolverEvent<any>) {
  const me = await currentResident(event);
  const identity = (event.identity || {}) as { username?: string; sub?: string };
  const username = identity.username || me.email || identity.sub;
  if (!username) throw new Error("Unauthorized: resident account required");

  const members = (await listBuildingMembers(me.buildingId)).filter((m) => m.residentId === me.id);
  await Promise.all(
    members.map((m) =>
      docClient.send(
        new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(me.buildingId), SK: SK.member(m.id) } }),
      ),
    ),
  );
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(me.buildingId), SK: SK.resident(me.id) },
      UpdateExpression: "REMOVE cognitoUserId, email, pushToken SET accountDeletedAt = :t",
      ExpressionAttributeValues: { ":t": now() },
    }),
  );
  await unlinkResident(me.id);
  try {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: USER_POOL_ID, Username: username }));
  } catch (e: any) {
    if (e?.name !== "UserNotFoundException") throw e;
  }
  return true;
}

async function createResident(
  event: AppSyncResolverEvent<{ input: CreateResidentInput }>,
) {
  const { input } = event.arguments;
  const id = generateId();
  const createdAt = now();

  // Look up tower/unit names for denormalization
  const [towerResult, unitResult] = await Promise.all([
    docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(input.buildingId), SK: SK.tower(input.towerId) },
      }),
    ),
    docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(input.buildingId), SK: SK.unit(input.unitId) },
      }),
    ),
  ]);

  const towerName = (towerResult.Item as TowerItem | undefined)?.name;
  const unitNumber = (unitResult.Item as UnitItem | undefined)?.number;

  const gsi1Keys = GSI1.residentProfile(id);

  // Provision a Cognito login (residentes group) so the resident can use the
  // mobile app. Requires an email; the resident's id is stored as
  // custom:residentId so the app can resolve their profile.
  let cognitoUserId: string | undefined;
  if (input.email && USER_POOL_ID) {
    cognitoUserId = await provisionUser({
      email: input.email,
      phone: input.phone,
      fullName: input.fullName,
      group: GROUP_RESIDENTS,
      attributes: {
        "custom:buildingId": input.buildingId,
        "custom:residentId": id,
      },
    });
  }

  const item: ResidentItem = {
    PK: PK.building(input.buildingId),
    SK: SK.resident(id),
    ...gsi1Keys,
    entityType: "RESIDENT",
    id,
    buildingId: input.buildingId,
    towerId: input.towerId,
    unitId: input.unitId,
    fullName: input.fullName,
    nameNormalized: normalizeName(input.fullName),
    phone: input.phone,
    email: input.email,
    cognitoUserId,
    towerName,
    unitNumber,
    createdAt,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return residentToGraphQL(item);
}

// ═══════════════════════════════════════════════════════════════════════════
// GUARD  (Cognito-only staff users — no DynamoDB entity)
// ═══════════════════════════════════════════════════════════════════════════

interface CreateGuardInput {
  buildingId: string;
  fullName: string;
  email: string;
  phone?: string | null;
}

async function createGuard(
  event: AppSyncResolverEvent<{ input: CreateGuardInput }>,
) {
  const { input } = event.arguments;
  const sub = await provisionUser({
    email: input.email,
    phone: input.phone,
    fullName: input.fullName,
    group: GROUP_GUARDS,
    attributes: { "custom:buildingId": input.buildingId },
  });
  return {
    id: sub,
    fullName: input.fullName,
    email: input.email,
    phone: input.phone ?? null,
    buildingId: input.buildingId,
    status: "FORCE_CHANGE_PASSWORD",
    createdAt: now(),
  };
}

async function listGuards(
  event: AppSyncResolverEvent<{ buildingId: string }>,
) {
  const { buildingId } = event.arguments;
  const res = await cognito.send(
    new ListUsersInGroupCommand({
      UserPoolId: USER_POOL_ID,
      GroupName: GROUP_GUARDS,
      Limit: 60,
    }),
  );
  const attr = (u: { Attributes?: { Name?: string; Value?: string }[] }, n: string) =>
    u.Attributes?.find((a) => a.Name === n)?.Value;
  const items = (res.Users || [])
    .map((u) => ({
      id: u.Username as string,
      fullName: attr(u, "name") || attr(u, "email") || (u.Username as string),
      email: attr(u, "email") || "",
      phone: attr(u, "phone_number") || null,
      buildingId: attr(u, "custom:buildingId") || null,
      status: u.UserStatus || null,
      createdAt: u.UserCreateDate
        ? new Date(u.UserCreateDate).toISOString()
        : null,
    }))
    .filter((g) => !buildingId || g.buildingId === buildingId);
  return { items, nextToken: null };
}

async function deleteGuard(
  event: AppSyncResolverEvent<{ username: string }>,
) {
  const { username } = event.arguments;
  // Only an admin of the guard's own building may remove the account, and only
  // guard accounts (never a resident or another admin).
  let u;
  try {
    u = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }));
  } catch (e: any) {
    if (e?.name === "UserNotFoundException") throw new NotFoundError("Guard", username);
    throw e;
  }
  const guardBuilding = u.UserAttributes?.find((a) => a.Name === "custom:buildingId")?.Value || "";
  const groups = await cognito.send(
    new AdminListGroupsForUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
  );
  if (!(groups.Groups || []).some((g) => g.GroupName === GROUP_GUARDS)) {
    throw new NotFoundError("Guard", username);
  }
  await requireAdminOf(event, guardBuilding);
  await cognito.send(
    new AdminDeleteUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
    }),
  );
  return username;
}

// ═══════════════════════════════════════════════════════════════════════════
// BUILDING ADMINISTRATORS — membership items PK BLDG#<b> / SK ADMIN#<sub>
// ═══════════════════════════════════════════════════════════════════════════

interface AdminMemberItem {
  PK: string;
  SK: string;
  entityType: "BUILDING_ADMIN";
  buildingId: string;
  userId: string;
  email: string;
  fullName: string;
  createdAt: string;
  createdBy: string;
  gsi1pk: string;
  gsi1sk: string;
}

function adminMemberOut(m: AdminMemberItem) {
  return {
    buildingId: m.buildingId,
    userId: m.userId,
    email: m.email,
    fullName: m.fullName,
    createdAt: m.createdAt,
  };
}

async function listBuildingAdmins(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const items: AdminMemberItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": ADMIN_SK_PREFIX },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...((r.Items as AdminMemberItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return items.sort((a, b) => a.fullName.localeCompare(b.fullName, "es")).map(adminMemberOut);
}

/**
 * Gives a person admin access to one building. Creates their login (admins
 * group, no building attribute) if they don't have one; an existing admin who
 * already manages another building just gains this one. Resident and guard
 * logins can't be promoted: roles stay separate.
 */
async function addBuildingAdmin(
  event: AppSyncResolverEvent<{ input: { buildingId: string; email: string; fullName: string } }>,
) {
  const { buildingId } = event.arguments.input;
  const email = (event.arguments.input.email || "").trim().toLowerCase();
  const fullName = (event.arguments.input.fullName || "").replace(/\s+/g, " ").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError("Escribe un correo válido.");
  if (fullName.length < 3) throw new ValidationError("Escribe el nombre completo.");

  const b = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.meta } }),
  );
  if (!b.Item) throw new NotFoundError("Building", buildingId);
  const seats = planOf(b.Item as BuildingItem).adminSeats;
  if (seats !== null) {
    // Before touching Cognito, so a refused add never creates or invites anyone.
    const members = await listAdminMembers(buildingId);
    const already = members.some((m) => (m.email || "").toLowerCase() === email);
    if (!already && members.length >= seats) {
      throw new ValidationError(
        `Tu plan incluye ${seats} ${seats === 1 ? "administrador" : "administradores"} y ya están ocupados. Escríbenos para agregar otro.`,
      );
    }
  }

  let sub: string | undefined;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: email }));
    const groups = await cognito.send(
      new AdminListGroupsForUserCommand({ UserPoolId: USER_POOL_ID, Username: email }),
    );
    const names = (groups.Groups || []).map((g) => g.GroupName);
    if (names.includes(GROUP_RESIDENTS) || names.includes(GROUP_GUARDS)) {
      throw new ValidationError("Ese correo ya es de un residente o de caseta. Usa otro correo para administración.");
    }
    if (!names.includes(GROUP.admin)) {
      await cognito.send(
        new AdminAddUserToGroupCommand({ UserPoolId: USER_POOL_ID, Username: email, GroupName: GROUP.admin }),
      );
    }
    sub = u.UserAttributes?.find((a) => a.Name === "sub")?.Value;
  } catch (e: any) {
    if (e?.name !== "UserNotFoundException") throw e;
    sub = await provisionUser({ email, fullName, group: GROUP.admin });
  }
  if (!sub) throw new Error("No se pudo obtener el usuario.");

  const item: AdminMemberItem = {
    PK: PK.building(buildingId),
    SK: ADMIN_SK(sub),
    entityType: "BUILDING_ADMIN",
    buildingId,
    userId: sub,
    email,
    fullName,
    createdAt: now(),
    createdBy: caller(event).sub,
    gsi1pk: ADMIN_GSI1PK(sub),
    gsi1sk: PK.building(buildingId),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  clearMembershipCache();
  return adminMemberOut(item);
}

async function removeBuildingAdmin(event: AppSyncResolverEvent<{ buildingId: string; userId: string }>) {
  const { buildingId, userId } = event.arguments;
  const c = caller(event);
  if (userId === c.sub && !c.isSuperAdmin) {
    throw new ValidationError("No puedes quitarte a ti mismo. Pide a otro administrador que lo haga.");
  }
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: ADMIN_SK(userId) },
        ConditionExpression: "attribute_exists(PK)",
      }),
    );
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") throw new NotFoundError("BuildingAdmin", userId);
    throw e;
  }
  clearMembershipCache();
  // The login stays: they may manage other buildings. With no memberships left
  // they simply see no building.
  return userId;
}

async function updateResident(
  event: AppSyncResolverEvent<{ input: UpdateResidentInput }>,
) {
  const { input } = event.arguments;
  const updates: string[] = [];
  const values: Record<string, unknown> = {};
  const names: Record<string, string> = {};

  if (input.fullName !== undefined) {
    updates.push("fullName = :fullName", "nameNormalized = :nameNormalized");
    values[":fullName"] = input.fullName;
    values[":nameNormalized"] = normalizeName(input.fullName);
  }
  if (input.phone !== undefined) {
    updates.push("phone = :phone");
    values[":phone"] = input.phone;
  }
  let clearInvite = false;
  if (input.email !== undefined) {
    const email = (input.email || "").trim().toLowerCase() || null;
    const current = (
      await docClient.send(
        new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(input.buildingId), SK: SK.resident(input.id) } }),
      )
    ).Item as ResidentItem | undefined;
    if (!current) throw new NotFoundError("Resident", input.id);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new ValidationError("Escribe un correo válido.");
    if (email !== ((current.email || "").toLowerCase() || null)) {
      const invite = await changeLoginEmail(current, email);
      if (invite) { updates.push("invitePending = :inv"); values[":inv"] = true; }
      else clearInvite = !email;
      updates.push("email = :email");
      values[":email"] = email;
    }
  }

  if (updates.length === 0) {
    // Nothing to update, return existing
    const existing = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(input.buildingId), SK: SK.resident(input.id) },
      }),
    );
    if (!existing.Item) throw new NotFoundError("Resident", input.id);
    return residentToGraphQL(existing.Item as ResidentItem);
  }

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(input.buildingId), SK: SK.resident(input.id) },
      UpdateExpression: `SET ${updates.join(", ")}${clearInvite ? " REMOVE invitePending, cognitoUserId" : ""}`,
      ExpressionAttributeValues: values,
      ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    }),
  );

  return residentToGraphQL(result.Attributes as ResidentItem);
}

/**
 * Re-sends the app invitation (new temporary password) to a resident who never
 * signed in. If their login no longer exists (expired/deleted), creates it again.
 */
async function resendInvitation(event: AppSyncResolverEvent<{ buildingId: string; residentId: string }>) {
  const { buildingId, residentId } = event.arguments;
  const got = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  const r = got.Item as ResidentItem | undefined;
  if (!r) throw new NotFoundError("Resident", residentId);
  if (!r.email) throw new ValidationError("El residente no tiene correo. Agrégalo para enviarle la invitación.");
  await inviteResident(r);
  return true;
}

async function deleteResident(
  event: AppSyncResolverEvent<{ buildingId: string; residentId: string }>,
) {
  const { buildingId, residentId } = event.arguments;
  const Key = { PK: PK.building(buildingId), SK: SK.resident(residentId) };
  const r = (await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key }))).Item as ResidentItem | undefined;
  if (!r) return residentId;
  // First the login: whoever moved out must not keep seeing the building.
  const login = await residentLogin(r);
  if (login) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: USER_POOL_ID, Username: login.username }));
  await unlinkResident(residentId);
  const passes = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": "PASS#" },
    }),
  );
  const members = (await listBuildingMembers(buildingId)).filter((m) => m.residentId === residentId);
  await Promise.all([
    ...((passes.Items || []) as { PK: string; SK: string }[]).map((p) =>
      docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME, Key: { PK: p.PK, SK: p.SK },
          UpdateExpression: "SET #s = :r", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":r": "REVOKED" },
        }),
      ),
    ),
    ...members.map((m) => docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: m.PK, SK: m.SK } }))),
  ]);
  await docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key }));
  return residentId;
}

async function clearPushToken(buildingId: string, residentId: string, only?: string) {
  await docClient
    .send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) },
        UpdateExpression: "REMOVE pushToken",
        ConditionExpression: only ? "pushToken = :t" : "attribute_exists(PK)",
        ...(only ? { ExpressionAttributeValues: { ":t": only } } : {}),
      }),
    )
    .catch((e) => { if (e?.name !== "ConditionalCheckFailedException") throw e; });
}

async function registerPushToken(
  event: AppSyncResolverEvent<{ residentId: string; buildingId: string; pushToken: string }>,
) {
  // The token says who is registering; client-sent ids are ignored.
  const { residentId, buildingId } = requireResidentCaller(event);
  const pushToken = (event.arguments.pushToken || "").trim();
  if (pushToken) {
    // The phone changed hands: only the person signed in now gets its notices
    // (they carry the pickup code).
    const previous = (await listBuildingResidents(buildingId)).filter((r) => r.pushToken === pushToken && r.id !== residentId);
    await Promise.all(previous.map((r) => clearPushToken(buildingId, r.id, pushToken)));
  } else {
    // Signing out.
    await clearPushToken(buildingId, residentId);
    return true;
  }
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) },
      UpdateExpression: "SET pushToken = :token",
      ExpressionAttributeValues: { ":token": pushToken },
      ConditionExpression: "attribute_exists(PK)",
    }),
  );
  return true;
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function residentToGraphQL(r: ResidentItem) {
  return {
    id: r.id,
    buildingId: r.buildingId,
    towerId: r.towerId,
    unitId: r.unitId,
    cognitoUserId: r.cognitoUserId,
    fullName: r.fullName,
    nameNormalized: r.nameNormalized,
    phone: r.phone,
    email: r.email,
    towerName: r.towerName,
    unitNumber: r.unitNumber,
    createdAt: r.createdAt,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// COMMUNITY: ANNOUNCEMENTS
// ═══════════════════════════════════════════════════════════════════════════

function announcementOut(a: AnnouncementItem) {
  return {
    id: a.id,
    buildingId: a.buildingId,
    title: a.title,
    body: a.body,
    createdBy: a.createdBy,
    createdAt: a.createdAt,
  };
}

async function listAnnouncements(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "ANNC#" },
    }),
  );
  const items = (r.Items as AnnouncementItem[]).map(announcementOut);
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // newest first
  return { items, nextToken: null };
}

async function createAnnouncement(
  event: AppSyncResolverEvent<{ input: { buildingId: string; title: string; body: string } }>,
) {
  const { input } = event.arguments;
  if (!input.title?.trim()) throw new ValidationError("Escribe un título.");
  if (!input.body?.trim()) throw new ValidationError("Escribe el mensaje.");

  const id = generateId();
  const ts = now();
  const item: AnnouncementItem = {
    PK: PK.building(input.buildingId),
    SK: SK.announcement(id),
    entityType: "ANNOUNCEMENT",
    id,
    buildingId: input.buildingId,
    title: input.title.trim(),
    body: input.body.trim(),
    createdBy: event.identity?.sub ?? "admin",
    createdAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));

  // Fan-out push to all residents of the building (fire-and-forget).
  if (process.env.NOTIFICATION_TOPIC_ARN) {
    try {
      await sns.send(
        new PublishCommand({
          TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
          Subject: "UrbantIA:ANNOUNCEMENT",
          Message: JSON.stringify({
            type: "ANNOUNCEMENT",
            buildingId: input.buildingId,
            title: item.title,
            body: item.body,
          }),
        }),
      );
    } catch (err) {
      console.error("[admin] ANNOUNCEMENT publish failed:", err);
    }
  }
  return announcementOut(item);
}

async function deleteAnnouncement(
  event: AppSyncResolverEvent<{ buildingId: string; announcementId: string }>,
) {
  const { buildingId, announcementId } = event.arguments;
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.announcement(announcementId) },
    }),
  );
  return announcementId;
}

// ═══════════════════════════════════════════════════════════════════════════
// COMMUNITY: REPORTS / INCIDENCIAS
// ═══════════════════════════════════════════════════════════════════════════

const REPORT_IMG: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const MAX_REPORT_PHOTOS = 3;
const MAX_REPORT_PHOTO_BYTES = 10 * 1024 * 1024;


const reportPhotoPrefix = (buildingId: string, residentId: string) => `report/${buildingId}/${residentId}/`;

async function reportOut(r: ReportItem) {
  const photoUrls = await Promise.all(
    (r.photoKeys || []).map((key) =>
      getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: BUCKET_NAME,
          Key: key,
          ResponseContentType: REPORT_IMG[key.split(".").pop()?.toLowerCase() || ""] || "image/jpeg",
        }),
        { expiresIn: 900 },
      ),
    ),
  );
  return {
    id: r.id,
    buildingId: r.buildingId,
    residentId: r.residentId,
    residentName: r.residentName ?? null,
    towerName: r.towerName ?? null,
    unitNumber: r.unitNumber ?? null,
    category: r.category,
    description: r.description,
    status: r.status,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt ?? null,
    photoUrls,
  };
}

/** Presigned PUT for one incident photo. Residents only; the key is tied to their token. */
async function getReportUploadUrl(event: AppSyncResolverEvent<{ fileExtension: string }>) {
  const { buildingId, residentId } = requireResidentCaller(event);
  const ext = (event.arguments.fileExtension || "").toLowerCase().replace(".", "");
  if (!REPORT_IMG[ext]) throw new ValidationError("Formato no permitido. Usa JPG, PNG o WEBP.");
  const uploadKey = `${reportPhotoPrefix(buildingId, residentId)}${generateId()}.${ext}`;
  const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET_NAME, Key: uploadKey }), {
    expiresIn: 300,
  });
  return { uploadUrl, uploadKey };
}

async function createReport(
  event: AppSyncResolverEvent<{
    input: { buildingId: string; residentId: string; category: string; description: string; photoKeys?: string[] | null };
  }>,
) {
  const { input } = event.arguments;
  if (!input.description?.trim()) throw new ValidationError("Describe el problema.");
  if (input.description.trim().length > 2000) throw new ValidationError("La descripción es demasiado larga.");

  // A resident can only report as themselves: take the ids from the token, not the client.
  const { buildingId, residentId } = requireResidentCaller(event);

  const photoKeys = [...new Set((input.photoKeys || []).filter(Boolean))];
  if (photoKeys.length > MAX_REPORT_PHOTOS) {
    throw new ValidationError(`Puedes adjuntar hasta ${MAX_REPORT_PHOTOS} fotos.`);
  }
  for (const key of photoKeys) {
    const ext = key.split(".").pop()?.toLowerCase() || "";
    if (!key.startsWith(reportPhotoPrefix(buildingId, residentId)) || key.includes("..") || !REPORT_IMG[ext]) {
      throw new ValidationError("No reconocemos una de las fotos. Súbela de nuevo.");
    }
    let size = 0;
    try {
      size = (await s3.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key }))).ContentLength ?? 0;
    } catch {
      throw new ValidationError("No encontramos una de las fotos. Intenta subirla de nuevo.");
    }
    if (size <= 0 || size > MAX_REPORT_PHOTO_BYTES) {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key })).catch(() => undefined);
      throw new ValidationError("Cada foto debe pesar menos de 10 MB.");
    }
  }

  // Denormalize the resident's name/location for the admin list.
  const res = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) },
    }),
  );
  const resident = res.Item as ResidentItem | undefined;
  if (!resident) throw new NotFoundError("Resident", residentId);

  const id = generateId();
  const ts = now();
  const item: ReportItem = {
    PK: PK.building(buildingId),
    SK: SK.report(id),
    ...GSI1.reportByResident(residentId, ts),
    entityType: "REPORT",
    id,
    buildingId,
    residentId,
    residentName: resident.fullName,
    towerName: resident.towerName,
    unitNumber: resident.unitNumber,
    category: input.category?.trim() || "General",
    description: input.description.trim(),
    status: ReportStatus.OPEN,
    createdAt: ts,
    ...(photoKeys.length ? { photoKeys } : {}),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return reportOut(item);
}

async function listReports(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const raw: ReportItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "RPT#" },
        ExclusiveStartKey: start,
      }),
    );
    raw.push(...((r.Items as ReportItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  const items = await Promise.all(raw.map(reportOut));
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items, nextToken: null };
}

async function listMyReports(event: AppSyncResolverEvent<{ residentId: string }>) {
  const { residentId } = requireResidentCaller(event);
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": "RPT#" },
      ScanIndexForward: false, // newest first
    }),
  );
  return { items: await Promise.all((r.Items as ReportItem[]).map(reportOut)), nextToken: null };
}

async function setReportStatus(
  event: AppSyncResolverEvent<{ buildingId: string; reportId: string; status: ReportStatus }>,
) {
  const { buildingId, reportId, status } = event.arguments;
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.report(reportId) },
      UpdateExpression:
        status === ReportStatus.RESOLVED
          ? "SET #s = :s, resolvedAt = :ts"
          : "SET #s = :s REMOVE resolvedAt",
      ConditionExpression: "attribute_exists(SK)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues:
        status === ReportStatus.RESOLVED ? { ":s": status, ":ts": now() } : { ":s": status },
      ReturnValues: "ALL_NEW",
    }),
  );
  return reportOut(r.Attributes as ReportItem);
}

// ═══════════════════════════════════════════════════════════════════════════
// COMMUNITY: DOCUMENTS
// ═══════════════════════════════════════════════════════════════════════════

const ALLOWED_DOC_EXT = new Set(["pdf", "jpg", "jpeg", "png", "doc", "docx"]);

function documentOut(d: DocumentItem) {
  return {
    id: d.id,
    buildingId: d.buildingId,
    title: d.title,
    s3Key: d.s3Key,
    createdBy: d.createdBy,
    createdAt: d.createdAt,
  };
}

async function listDocuments(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "DOC#" },
    }),
  );
  const items = (r.Items as DocumentItem[]).map(documentOut);
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items, nextToken: null };
}

async function createDocument(
  event: AppSyncResolverEvent<{ input: { buildingId: string; title: string; fileExtension: string } }>,
) {
  const { input } = event.arguments;
  if (!input.title?.trim()) throw new ValidationError("Escribe un título.");
  const ext = input.fileExtension.toLowerCase().replace(".", "");
  if (!ALLOWED_DOC_EXT.has(ext)) {
    throw new ValidationError(`No se aceptan archivos ${ext}. Usa: ${[...ALLOWED_DOC_EXT].join(", ")}.`);
  }

  const id = generateId();
  const s3Key = `document/${input.buildingId}/${id}.${ext}`;
  const item: DocumentItem = {
    PK: PK.building(input.buildingId),
    SK: SK.document(id),
    entityType: "DOCUMENT",
    id,
    buildingId: input.buildingId,
    title: input.title.trim(),
    s3Key,
    createdBy: event.identity?.sub ?? "admin",
    createdAt: now(),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));

  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: BUCKET_NAME, Key: s3Key }),
    { expiresIn: 300 },
  );
  return { document: documentOut(item), uploadUrl };
}

async function getDocumentUrl(
  event: AppSyncResolverEvent<{ buildingId: string; documentId: string }>,
) {
  const { buildingId, documentId } = event.arguments;
  const r = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.document(documentId) },
    }),
  );
  const doc = r.Item as DocumentItem | undefined;
  if (!doc) throw new NotFoundError("Document", documentId);
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET_NAME, Key: doc.s3Key }), {
    expiresIn: 300,
  });
}

async function deleteDocument(
  event: AppSyncResolverEvent<{ buildingId: string; documentId: string }>,
) {
  const { buildingId, documentId } = event.arguments;
  const r = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.document(documentId) },
    }),
  );
  const doc = r.Item as DocumentItem | undefined;
  if (doc) {
    // Best-effort remove the S3 object, then the metadata row.
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: doc.s3Key }));
    } catch (err) {
      console.error("[admin] deleteDocument S3 delete failed:", err);
    }
  }
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.document(documentId) },
    }),
  );
  return documentId;
}

export const handler = withErrorLog("admin", run, { createAnnouncement: "announcements", createReport: "reports" });
