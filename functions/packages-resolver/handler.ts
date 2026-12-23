/**
 * UrbantIA — packages-resolver Lambda Handler
 *
 * Multi-resolver: handles all package-related queries & mutations
 * that don't need their own dedicated Lambda.
 *
 * Fields handled:
 *   Query.getPackage
 *   Query.listPackagesByStatus
 *   Query.listMyPackages
 *   Query.verifyPickupCode
 *   Mutation.markPackageReturned    (staff: returned to the carrier, resident is told)
 *   Query.listForgottenPackages     (staff: packages waiting 3+ days, with escalation stage)
 *   Query.findUnitPendingPackages   (guard: pickup by unit, e.g. "Dublin 1003")
 *   Query.searchDeliveredPackages   (admin/guard: delivery evidence with filters)
 *   Mutation.parsePackageDictation  (guard dictates the package → Claude fills the form)
 *   Mutation.sharePackagePickup / revokePackagePickupShare  (resident shares a pickup slip)
 *   Query.getPackagePickupShare     (public, API key: the shared slip page)
 *   Query.verifyPackagePickupShare  (guard scanned the slip's QR)
 *
 * The pickup code is the resident's proof of identity, so it is never returned
 * to guards (masked); residents and admins still see it.
 */
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { randomBytes } from "node:crypto";
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { FIRST_REMINDER_DAYS, daysWaiting, forgottenStage, returnDate } from "../shared/forgotten.js";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { docClient } from "../shared/dynamo-client.js";
import {
  TABLE_NAME,
  PK,
  SK,
  GSI_NAMES,
  GSI2,
  BUCKET_NAME,
} from "../shared/constants.js";
import type { AppSyncResolverEvent, BuildingItem, PackageItem, PackageShareItem, ResidentItem } from "../shared/types.js";
import { PackageStatus } from "../shared/types.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "../shared/errors.js";
import { actorName, now } from "../shared/utils.js";
import {
  callerGroups as groupsOf,
  requireStaff,
  listBuildingResidents,
  anyActiveAccount,
  activeAccountKeys,
  isActiveIn,
} from "../shared/accounts.js";
import { authorize, inModule, caller, canStaff, requireResidentCaller, type Policy } from "../shared/authz.js";

import { withErrorLog } from "../shared/errlog.js";
// Who may call each field (deny by default — see shared/authz.ts).
export const POLICY: Policy = inModule("PACKAGES", {
  getPackage: "member", // residents: only their unit's packages (checked below)
  listMyPackages: "resident",
  sharePackagePickup: "resident",
  revokePackagePickupShare: "resident",
  getPackagePickupShare: "public", // pickup slip page, random token
  verifyPickupCode: "authenticated", // handler: only packages of the caller's buildings
  verifyPackagePickupShare: "authenticated", // handler: staff of the package's building
  listPackagesByStatus: "staff",
  pendingPickupSnapshot: "staff",
  listPackagesToNotice: "staff",
  listForgottenPackages: "staff",
  findUnitPendingPackages: "staff",
  findUnitDeliveredPackages: "staff",
  searchDeliveredPackages: "staff",
  markPackageNoticed: "staff",
  markPackageReturned: "staff",
  parsePackageDictation: "staff",
  // Realtime subscriptions (authorized when the client subscribes).
  onPackageRegistered: "staff",
  onPackagePickedUp: "staff",
  onMyPackageUpdated: "resident",
});

const MASKED_CODE = "••••••";
const sns = new SNSClient({});
const s3 = new S3Client({});

/**
 * Admins (and guards, where allowed) get short-lived links to the pickup
 * signature and evidence/ID photo. A link is only issued when the file is
 * really in S3: a failed upload from the phone used to produce a link that
 * opened an S3 "AccessDenied" page. Those come back flagged as missing.
 */
async function objectExists(Key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key }));
    return true;
  } catch (e: any) {
    // Without s3:ListBucket a missing key answers 403 instead of 404.
    const code = e?.$metadata?.httpStatusCode;
    if (code === 404 || code === 403 || e?.name === "NotFound") return false;
    throw e;
  }
}

async function withSignatureUrls<T extends { signatureKey?: string | null; evidencePhotoKey?: string | null }>(
  event: AppSyncResolverEvent<any>,
  items: T[],
  allowStaff = false,
): Promise<(T & { signatureUrl?: string; evidencePhotoUrl?: string; signatureMissing?: boolean; evidenceMissing?: boolean })[]> {
  const g = groupsOf(event);
  if (!g.includes("admins") && !(allowStaff && g.includes("guardias"))) return items;
  const link = async (Key: string): Promise<string | null> =>
    (await objectExists(Key))
      ? getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET_NAME, Key }), { expiresIn: 900 })
      : null;
  return Promise.all(
    items.map(async (p) => {
      const [sig, ev] = await Promise.all([
        p.signatureKey ? link(p.signatureKey) : Promise.resolve(undefined),
        p.evidencePhotoKey ? link(p.evidencePhotoKey) : Promise.resolve(undefined),
      ]);
      return {
        ...p,
        ...(sig ? { signatureUrl: sig } : {}),
        ...(ev ? { evidencePhotoUrl: ev } : {}),
        ...(sig === null ? { signatureMissing: true } : {}),
        ...(ev === null ? { evidenceMissing: true } : {}),
      };
    }),
  );
}

/** Strip DynamoDB internal keys from the response */
function toGraphQL(item: PackageItem, hideCode = false) {
  return {
    id: item.id,
    buildingId: item.buildingId,
    towerId: item.towerId,
    unitId: item.unitId,
    residentId: item.residentId,
    residentName: item.residentName,
    recipientName: item.recipientName,
    packageType: item.packageType,
    packageDescription: item.packageDescription,
    towerName: item.towerName,
    unitNumber: item.unitNumber,
    status: item.status,
    carrier: item.carrier,
    trackingNumber: item.trackingNumber,
    labelPhotoKey: item.labelPhotoKey,
    evidencePhotoKey: item.evidencePhotoKey,
    pickupCode: hideCode ? MASKED_CODE : item.pickupCode,
    ocrRawData: item.ocrRawData,
    registeredBy: item.registeredBy,
    receivedByName: item.receivedByName,
    deliveredBy: item.deliveredBy,
    deliveredByName: item.deliveredByName ?? null,
    deliveredAt: item.deliveredAt,
    deliveryMethod: item.deliveryMethod ?? (item.deliveredAt ? "CODE" : null),
    // Only the resident side needs it (to show / revoke the shared slip).
    shareToken: hideCode ? null : item.shareToken ?? null,
    sharedPickerName: hideCode ? null : item.sharePickerName ?? null,
    pickedUpByName: item.pickedUpByName,
    registeredOffline: !!item.registeredOffline,
    signatureKey: item.signatureKey,
    notifiedAt: item.notifiedAt,
    noticeVia: item.noticeVia ?? null,
    noticeAt: item.noticeAt ?? null,
    noticeBy: item.noticeBy ?? null,
    escalationStage: item.escalationStage ?? null,
    reminderCount: item.reminderCount ?? 0,
    lastReminderAt: item.lastReminderAt ?? null,
    returnedAt: item.returnedAt ?? null,
    returnedByName: item.returnedByName ?? null,
    returnReason: item.returnReason ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt,
  };
}

/** Guards must never read pickup codes (admins and residents may). */
const isGuardOnly = (event: AppSyncResolverEvent<any>) => {
  const g = groupsOf(event);
  return g.includes("guardias") && !g.includes("admins");
};

const run = async (event: AppSyncResolverEvent<any>) => {
  const field = event.info.fieldName;

  await authorize(event, POLICY);

  switch (field) {
    // Subscriptions: the check above is the whole job; a resident may only
    // listen to their own packages.
    case "onPackageRegistered":
    case "onPackagePickedUp":
      return null;
    case "onMyPackageUpdated":
      if (event.arguments.residentId !== requireResidentCaller(event).residentId) {
        throw new UnauthorizedError("Solo puedes escuchar tus propios paquetes.");
      }
      return null;
    case "getPackage":
      return getPackage(event);
    case "listPackagesByStatus":
      return listPackagesByStatus(event);
    case "listMyPackages":
      return listMyPackages(event);
    case "verifyPickupCode":
      return verifyPickupCode(event);
    case "markPackageReturned":
      return markPackageReturned(event);
    case "listForgottenPackages":
      return listForgottenPackages(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "findUnitPendingPackages":
      return findUnitPendingPackages(event);
    case "findUnitDeliveredPackages":
      return findUnitDeliveredPackages(event);
    case "searchDeliveredPackages":
      return searchDeliveredPackages(event);
    case "pendingPickupSnapshot":
      return pendingPickupSnapshot(event);
    case "listPackagesToNotice":
      return listPackagesToNotice(event);
    case "markPackageNoticed":
      return markPackageNoticed(event);
    case "sharePackagePickup":
      return sharePackagePickup(event as AppSyncResolverEvent<{ buildingId: string; packageId: string; pickerName?: string }>);
    case "revokePackagePickupShare":
      return revokePackagePickupShare(event as AppSyncResolverEvent<{ buildingId: string; packageId: string }>);
    case "getPackagePickupShare":
      return getPackagePickupShare(event as AppSyncResolverEvent<{ token: string }>);
    case "verifyPackagePickupShare":
      return verifyPackagePickupShare(event as AppSyncResolverEvent<{ token: string }>);
    case "parsePackageDictation":
      return parsePackageDictation(event as AppSyncResolverEvent<{ buildingId: string; text: string }>);
    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ─── Query.getPackage ────────────────────────────────────────────────────

async function getPackage(
  event: AppSyncResolverEvent<{ buildingId: string; packageId: string }>,
) {
  const { buildingId, packageId } = event.arguments;
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: PK.building(buildingId),
        SK: SK.package(packageId),
      },
    }),
  );
  if (!result.Item) return null;
  const item = result.Item as PackageItem;
  if (!(await canStaff(caller(event), buildingId))) await requirePackageOwner(event, item);
  const [pkg] = await withSignatureUrls(event, [toGraphQL(item, isGuardOnly(event))]);
  return pkg;
}

// ─── Query.listPackagesByStatus (GSI2) ───────────────────────────────────

async function listPackagesByStatus(
  event: AppSyncResolverEvent<{
    buildingId: string;
    status: PackageStatus;
    limit?: number;
    nextToken?: string;
  }>,
) {
  const { buildingId, status, limit = 20, nextToken } = event.arguments;
  const gsi2pk = `BLDG#${buildingId}#ST#${status}`;

  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI2,
      KeyConditionExpression: "gsi2pk = :pk",
      ExpressionAttributeValues: { ":pk": gsi2pk },
      ScanIndexForward: false, // newest first
      Limit: limit,
      ...(nextToken
        ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
        : {}),
    }),
  );

  const hide = isGuardOnly(event);
  return {
    items: await withSignatureUrls(event, (result.Items as PackageItem[]).map((p) => toGraphQL(p, hide))),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
      : null,
  };
}

// ─── Query.listMyPackages (GSI1) ─────────────────────────────────────────

async function listMyPackages(
  event: AppSyncResolverEvent<{
    residentId: string;
    limit?: number;
    nextToken?: string;
  }>,
) {
  // Always the caller's own packages: the residentId argument is ignored.
  const { residentId } = requireResidentCaller(event);
  const { limit = 20, nextToken } = event.arguments;

  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :skPrefix)",
      ExpressionAttributeValues: {
        ":pk": `RES#${residentId}`,
        ":skPrefix": "PKG#",
      },
      ScanIndexForward: false,
      Limit: limit,
      ...(nextToken
        ? { ExclusiveStartKey: JSON.parse(Buffer.from(nextToken, "base64url").toString()) }
        : {}),
    }),
  );

  return {
    items: (result.Items as PackageItem[]).map((p) => toGraphQL(p)),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString("base64url")
      : null,
  };
}

// ─── Query.verifyPickupCode (GSI3) ───────────────────────────────────────

async function verifyPickupCode(
  event: AppSyncResolverEvent<{ code: string }>,
) {
  const { code } = event.arguments;
  if (!/^[A-Za-z0-9]{3,12}$/.test(code || "")) return null;

  // Codes are unique per building, not globally: two buildings can share one.
  // Only packages of a building the caller works in count.
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI3,
      KeyConditionExpression: "gsi3pk = :pk",
      ExpressionAttributeValues: { ":pk": `CODE#${code}` },
    }),
  );
  const c = caller(event);
  for (const it of (result.Items || []) as PackageItem[]) {
    if (await canStaff(c, it.buildingId)) return toGraphQL(it, isGuardOnly(event));
  }
  return null;
}

// ─── Shared pickup slip ───────────────────────────────────────────────────
//
// A resident who can't come down shares a "ficha de retiro" (link + QR) with
// whoever will pick the package up, like a visit pass. The slip is a random
// token stored as PKGSHARE#<token> → package; the package keeps the token so
// sharing again reuses it and revoking kills it. The guard scans the QR
// (verifyPackagePickupShare) and confirms with confirmPickup({ shareToken }),
// so the guard still never sees the pickup code.

const SHARE_PREFIX = "PKGPICKUP:";
const SHARE_TTL_DAYS = 60;
const isPendingStatus = (s: PackageStatus) => s === PackageStatus.RECIBIDO || s === PackageStatus.NOTIFICADO;

function claim(event: AppSyncResolverEvent<any>, name: string): string | undefined {
  const v = ((event.identity as any)?.claims || {})[name];
  return typeof v === "string" && v ? v : undefined;
}

async function loadPackage(buildingId: string, packageId: string): Promise<PackageItem> {
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.package(packageId) } }),
  );
  if (!r.Item) throw new NotFoundError("Package", packageId);
  return r.Item as PackageItem;
}

/** The package must belong to the caller's unit (titular or a household account). */
async function requirePackageOwner(event: AppSyncResolverEvent<any>, pkg: PackageItem) {
  const groups = groupsOf(event);
  const residentId = claim(event, "custom:residentId");
  const buildingId = claim(event, "custom:buildingId");
  if (!groups.includes("residentes") || !residentId || buildingId !== pkg.buildingId) {
    throw new UnauthorizedError("Solo el residente del departamento puede compartir este paquete.");
  }
  if (residentId === pkg.residentId) return;
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(pkg.buildingId), SK: SK.resident(residentId) } }),
  );
  if ((r.Item as ResidentItem | undefined)?.unitId !== pkg.unitId) {
    throw new UnauthorizedError("Este paquete no es de tu departamento.");
  }
}

async function sharePackagePickup(
  event: AppSyncResolverEvent<{ buildingId: string; packageId: string; pickerName?: string }>,
) {
  const { buildingId, packageId } = event.arguments;
  const pickerName = event.arguments.pickerName?.trim().replace(/\s+/g, " ").slice(0, 80) || undefined;
  const pkg = await loadPackage(buildingId, packageId);
  await requirePackageOwner(event, pkg);
  if (!isPendingStatus(pkg.status)) throw new ValidationError("Este paquete ya no está en caseta.");

  const token = pkg.shareToken || randomBytes(18).toString("base64url");
  const ts = now();
  const item: PackageShareItem = {
    PK: PK.packageShare(token),
    SK: SK.meta,
    entityType: "PACKAGE_SHARE",
    token,
    buildingId,
    packageId,
    residentId: pkg.residentId,
    ...(pickerName ? { pickerName } : {}),
    createdAt: ts,
    ttl: Math.floor(Date.now() / 1000) + SHARE_TTL_DAYS * 86400,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.package(packageId) },
      UpdateExpression: pickerName
        ? "SET shareToken = :t, sharePickerName = :n, updatedAt = :u"
        : "SET shareToken = :t, updatedAt = :u REMOVE sharePickerName",
      ExpressionAttributeValues: { ":t": token, ":u": ts, ...(pickerName ? { ":n": pickerName } : {}) },
    }),
  );
  return { shareToken: token, pickerName: pickerName ?? null, shareUrlPath: `retiro.html#${token}` };
}

async function revokePackagePickupShare(event: AppSyncResolverEvent<{ buildingId: string; packageId: string }>) {
  const { buildingId, packageId } = event.arguments;
  const pkg = await loadPackage(buildingId, packageId);
  await requirePackageOwner(event, pkg);
  if (!pkg.shareToken) return true;
  await docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.packageShare(pkg.shareToken), SK: SK.meta } }));
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.package(packageId) },
      UpdateExpression: "REMOVE shareToken, sharePickerName SET updatedAt = :u",
      ExpressionAttributeValues: { ":u": now() },
    }),
  );
  return true;
}

/** Token → package, only while the slip is still the package's current one. */
async function resolveShare(rawToken: string): Promise<{ share: PackageShareItem; pkg: PackageItem } | null> {
  const token = (rawToken || "").trim().replace(/^.*#/, "").replace(new RegExp(`^${SHARE_PREFIX}`), "");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.packageShare(token), SK: SK.meta } }),
  );
  const share = r.Item as PackageShareItem | undefined;
  if (!share) return null;
  const p = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(share.buildingId), SK: SK.package(share.packageId) } }),
  );
  const pkg = p.Item as PackageItem | undefined;
  if (!pkg || pkg.shareToken !== token) return null;
  return { share, pkg };
}

async function getPackagePickupShare(event: AppSyncResolverEvent<{ token: string }>) {
  const found = await resolveShare(event.arguments.token);
  if (!found) return null;
  const { share, pkg } = found;
  const b = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(pkg.buildingId), SK: SK.meta } }),
  );
  const pending = isPendingStatus(pkg.status);
  return {
    shareToken: share.token,
    buildingName: (b.Item as BuildingItem | undefined)?.name ?? null,
    towerName: pkg.towerName ?? null,
    unitNumber: pkg.unitNumber ?? null,
    carrier: pkg.carrier ?? null,
    packageType: pkg.packageType ?? null,
    packageDescription: pkg.packageDescription ?? null,
    recipientName: pkg.recipientName ?? null,
    pickerName: share.pickerName ?? null,
    status: pkg.status,
    arrivedAt: pkg.createdAt,
    deliveredAt: pkg.deliveredAt ?? null,
    // Fallback if the guard's camera fails: the holder can dictate it.
    pickupCode: pending ? pkg.pickupCode : null,
  };
}

async function verifyPackagePickupShare(event: AppSyncResolverEvent<{ token: string }>) {
  const found = await resolveShare(event.arguments.token);
  if (!found) throw new ValidationError("Esta ficha ya no es válida. Pide al residente que la comparta de nuevo.");
  const { share, pkg } = found;
  await requireStaff(event, pkg.buildingId);
  if (pkg.status === PackageStatus.ENTREGADO) throw new ValidationError("Este paquete ya fue entregado.");
  if (!isPendingStatus(pkg.status)) throw new ValidationError("Este paquete ya no está en caseta.");
  return { ...toGraphQL(pkg, true), sharedPickerName: share.pickerName ?? null };
}

// ─── Query.findUnitPendingPackages ─────────────────────────────────────────
//
// The guard types what the resident says ("Dublin 1003", "dublin-1003", "1003").
// We load the building's pending packages (RECIBIDO + NOTIFICADO via GSI2),
// keep those whose unit number matches and, if a tower was given, whose tower
// name matches, then group them by unit and attach whether the unit has an
// active app account.

const normTxt = (s?: string) =>
  (s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ").trim();

async function pendingPackages(buildingId: string): Promise<PackageItem[]> {
  const out: PackageItem[] = [];
  for (const status of [PackageStatus.RECIBIDO, PackageStatus.NOTIFICADO]) {
    let start: Record<string, unknown> | undefined;
    do {
      const r = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          IndexName: GSI_NAMES.GSI2,
          KeyConditionExpression: "gsi2pk = :pk",
          ExpressionAttributeValues: { ":pk": `BLDG#${buildingId}#ST#${status}` },
          ExclusiveStartKey: start,
        }),
      );
      out.push(...((r.Items as PackageItem[]) || []));
      start = r.LastEvaluatedKey;
    } while (start);
  }
  return out;
}

async function findUnitPendingPackages(
  event: AppSyncResolverEvent<{ buildingId: string; query: string }>,
) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);

  const q = normTxt(event.arguments.query).replace(/[-#,.]/g, " ").replace(/\b(TORRE|DEPTO|DEPARTAMENTO|DEP|DPTO|EDIFICIO|NUMERO|NO)\b/g, " ").replace(/\s+/g, " ").trim();
  if (q.length < 1) throw new ValidationError("Escribe el departamento, p. ej. Dublin 1003");
  if (q.length > 60) throw new ValidationError("Búsqueda demasiado larga");

  // Last token with a digit is the unit; everything before it is the tower.
  const tokens = q.split(" ");
  let unitIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) if (/\d/.test(tokens[i])) { unitIdx = i; break; }
  const unitQ = unitIdx >= 0 ? tokens[unitIdx] : "";
  const towerQ = tokens.filter((_, i) => i !== unitIdx).join(" ");

  const all = await pendingPackages(buildingId);
  const matches = all.filter((p) => {
    const unit = normTxt(p.unitNumber);
    const tower = normTxt(p.towerName);
    if (unitQ && unit !== unitQ) return false;
    if (towerQ && !tower.includes(towerQ) && !towerQ.includes(tower)) return false;
    if (!unitQ && !towerQ) return false;
    // Tower-only search ("Dublin") is too broad to be useful; require the unit.
    return !!unitQ;
  });
  if (matches.length === 0) return [];

  const byUnit = new Map<string, PackageItem[]>();
  for (const p of matches) byUnit.set(p.unitId, [...(byUnit.get(p.unitId) || []), p]);

  const residents = await listBuildingResidents(buildingId);
  const hide = isGuardOnly(event);
  const units = await Promise.all(
    [...byUnit.entries()].map(async ([unitId, pkgs]) => {
      const unitResidents = residents.filter((r) => r.unitId === unitId);
      pkgs.sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // oldest first
      return {
        unitId,
        towerId: pkgs[0].towerId,
        towerName: pkgs[0].towerName ?? null,
        unitNumber: pkgs[0].unitNumber ?? null,
        hasActiveAccount: await anyActiveAccount(unitResidents),
        residentNames: unitResidents.map((r) => r.fullName),
        packages: pkgs.map((p) => toGraphQL(p, hide)),
      };
    }),
  );
  return units.sort((a, b) => `${a.towerName}`.localeCompare(`${b.towerName}`));
}

// ─── Query.findUnitDeliveredPackages ───────────────────────────────────────
//
// What the guard sees under the search on the pickup screen: everything handed
// over to that unit recently, so a resident asking "¿ya me entregaron…?" gets an
// answer with proof (who delivered it, who picked it up, signature, photo).

async function findUnitDeliveredPackages(
  event: AppSyncResolverEvent<{ buildingId: string; query: string; days?: number }>,
) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);
  const days = Math.min(Math.max(event.arguments.days ?? 15, 1), 60);

  const q = normTxt(event.arguments.query).replace(/[-#,.]/g, " ").replace(/\b(TORRE|DEPTO|DEPARTAMENTO|DEP|DPTO|EDIFICIO|NUMERO|NO)\b/g, " ").replace(/\s+/g, " ").trim();
  const tokens = q.split(" ").filter(Boolean);
  let unitIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) if (/\d/.test(tokens[i])) { unitIdx = i; break; }
  if (unitIdx < 0) return [];
  const unitQ = tokens[unitIdx];
  const towerQ = tokens.filter((_, i) => i !== unitIdx).join(" ");

  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  // gsi2sk is the package's createdAt; anything delivered in the window was
  // registered at most a few weeks before it (packages expire after that).
  const createdFloor = new Date(Date.now() - (days + 45) * 86_400_000).toISOString();
  const items: PackageItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI2,
        KeyConditionExpression: "gsi2pk = :pk AND gsi2sk >= :floor",
        FilterExpression: "deliveredAt >= :since",
        ExpressionAttributeValues: {
          ":pk": `BLDG#${buildingId}#ST#${PackageStatus.ENTREGADO}`,
          ":floor": createdFloor,
          ":since": since,
        },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...((r.Items as PackageItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);

  const matches = items
    .filter((p) => {
      if (normTxt(p.unitNumber) !== unitQ) return false;
      const tower = normTxt(p.towerName);
      return !towerQ || tower.includes(towerQ) || towerQ.includes(tower);
    })
    .sort((a, b) => `${b.deliveredAt}`.localeCompare(`${a.deliveredAt}`))
    .slice(0, 50);

  // Delivered → the pickup code is spent, but still never show it to guards.
  return withSignatureUrls(event, matches.map((p) => toGraphQL(p, true)), true);
}

// ─── Query.searchDeliveredPackages ────────────────────────────────────────
//
// Admin panel and guard history: "show me the proof it was delivered", with
// filters (unit / name / tracking text, date range, method, carrier, only
// deliveries with a signature or photo). Newest delivery first.

const DELIVERY_METHODS = new Set(["CODE", "SHARED", "SIGNATURE", "SIGNATURE_NO_CODE", "OFFLINE_SIGNATURE"]);
const MAX_RANGE_DAYS = 366;

function parseDay(v: string | null | undefined, endOfDay: boolean): Date | null {
  if (!v) return null;
  const s = v.trim();
  // Plain dates are whole days in Mexico City time (UTC-6, no DST).
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? new Date(`${s}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}-06:00`)
    : new Date(s);
  if (isNaN(d.getTime())) throw new ValidationError(`Fecha inválida: ${v}`);
  return d;
}

async function searchDeliveredPackages(
  event: AppSyncResolverEvent<{
    buildingId: string;
    filter?: {
      text?: string | null;
      from?: string | null;
      to?: string | null;
      method?: string | null;
      carrier?: string | null;
      withEvidence?: boolean | null;
    } | null;
  }>,
) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);
  const f = event.arguments.filter ?? {};

  const to = parseDay(f.to, true) ?? new Date();
  const from = parseDay(f.from, false) ?? new Date(to.getTime() - 30 * 86_400_000);
  if (from > to) throw new ValidationError("La fecha inicial es posterior a la final");
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
    throw new ValidationError("El rango máximo es de un año");
  }
  const method = f.method?.trim().toUpperCase() || "";
  if (method && !DELIVERY_METHODS.has(method)) throw new ValidationError(`Método inválido: ${f.method}`);
  const carrier = normTxt(f.carrier ?? "");

  // gsi2sk is the package's createdAt; a package delivered in the range was
  // registered at most a couple of months before it.
  const createdFloor = new Date(from.getTime() - 60 * 86_400_000).toISOString();
  const items: PackageItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI2,
        KeyConditionExpression: "gsi2pk = :pk AND gsi2sk >= :floor",
        FilterExpression: "deliveredAt BETWEEN :from AND :to",
        ExpressionAttributeValues: {
          ":pk": `BLDG#${buildingId}#ST#${PackageStatus.ENTREGADO}`,
          ":floor": createdFloor,
          ":from": from.toISOString(),
          ":to": to.toISOString(),
        },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...((r.Items as PackageItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);

  // Free text: every word must appear somewhere in the package's searchable
  // fields, so "dublin 1003", "1003 dhl" or "claudia" all work.
  const words = normTxt(f.text ?? "")
    .replace(/[-#,.]/g, " ")
    .replace(/\b(TORRE|DEPTO|DEPARTAMENTO|DEP|DPTO|EDIFICIO|NUMERO|NO)\b/g, " ")
    .split(" ")
    .filter(Boolean);

  const matches = items
    .filter((p) => {
      if (method && (p.deliveryMethod ?? "CODE") !== method) return false;
      if (carrier && !normTxt(p.carrier).includes(carrier)) return false;
      if (f.withEvidence && !p.signatureKey && !p.evidencePhotoKey) return false;
      if (!words.length) return true;
      const unit = normTxt(p.unitNumber);
      const hay = normTxt(
        [p.towerName, p.residentName, p.recipientName, p.pickedUpByName, p.trackingNumber, p.carrier, p.deliveredByName]
          .filter(Boolean)
          .join(" "),
      );
      // Short numbers are unit numbers and match exactly ("101" must not hit
      // "1010" or a tracking number); anything else matches any field.
      return words.every((w) => (/^\d{1,5}$/.test(w) ? unit === w : hay.includes(w) || unit === w));
    })
    .sort((a, b) => `${b.deliveredAt}`.localeCompare(`${a.deliveredAt}`))
    .slice(0, 200);

  return withSignatureUrls(event, matches.map((p) => toGraphQL(p, true)), true);
}

// ─── Mutation.markPackageReturned ─────────────────────────────────────────

async function markPackageReturned(
  event: AppSyncResolverEvent<{ buildingId: string; packageId: string; reason?: string }>,
) {
  const { buildingId, packageId } = event.arguments;
  // Only the guardhouse / administration can return a package.
  await requireStaff(event, buildingId);
  const reason = event.arguments.reason?.trim().slice(0, 120) || undefined;
  const updatedAt = now();

  const pkg = await loadPackage(buildingId, packageId);
  if (pkg.status === PackageStatus.ENTREGADO) throw new ValidationError("Este paquete ya fue entregado");
  if (pkg.status === PackageStatus.DEVUELTO) return toGraphQL(pkg, isGuardOnly(event)); // idempotent

  const newGsi2Keys = GSI2.packageByStatus(buildingId, PackageStatus.DEVUELTO, pkg.createdAt);
  let result;
  try {
    result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.package(packageId) },
        UpdateExpression: `
          SET #status = :status,
              updatedAt = :updatedAt,
              returnedAt = :updatedAt,
              returnedByName = :by,
              gsi2pk = :gsi2pk,
              gsi2sk = :gsi2sk
              ${reason ? ", returnReason = :reason" : ""}
          REMOVE gsi3pk, shareToken, sharePickerName
        `,
        // Picked up by someone else meanwhile → don't overwrite the delivery.
        ConditionExpression: "#status IN (:r, :n)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": PackageStatus.DEVUELTO,
          ":updatedAt": updatedAt,
          ":by": actorName(event),
          ":gsi2pk": newGsi2Keys.gsi2pk,
          ":gsi2sk": newGsi2Keys.gsi2sk,
          ":r": PackageStatus.RECIBIDO,
          ":n": PackageStatus.NOTIFICADO,
          ...(reason ? { ":reason": reason } : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ValidationError("Este paquete ya no está en caseta");
    }
    throw err;
  }

  // A shared pickup slip stops working.
  if (pkg.shareToken) {
    await docClient
      .send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.packageShare(pkg.shareToken), SK: SK.meta } }))
      .catch((err) => console.error("[packages] share cleanup failed:", err));
  }

  if (process.env.NOTIFICATION_TOPIC_ARN) {
    await sns
      .send(
        new PublishCommand({
          TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
          Subject: "UrbantIA:PACKAGE_RETURNED",
          Message: JSON.stringify({
            type: "PACKAGE_RETURNED",
            buildingId,
            residentId: pkg.residentId,
            packageId,
            carrier: pkg.carrier,
            reason,
          }),
        }),
      )
      .catch((err) => console.error("[packages] PACKAGE_RETURNED publish failed:", err));
  }

  return toGraphQL(result.Attributes as PackageItem, isGuardOnly(event));
}

// ─── Query.listForgottenPackages ─────────────────────────────────────────
//
// Packages waiting 3+ days, oldest first, with their escalation stage
// (RECORDATORIO 3+, ADMINISTRACION 15+, POR_DEVOLVER 30+), the date they'll be
// returned and how many reminders the resident got. Feeds the guard home and
// the admin panel.

async function listForgottenPackages(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);
  const [pending, residents] = await Promise.all([pendingPackages(buildingId), listBuildingResidents(buildingId)]);
  const byId = new Map(residents.map((r) => [r.id, r]));
  const hide = isGuardOnly(event);
  const t = Date.now();
  return pending
    .map((p) => ({ p, days: daysWaiting(p.createdAt, t) }))
    .filter((x) => x.days >= FIRST_REMINDER_DAYS)
    .sort((a, b) => b.days - a.days)
    .map(({ p, days }) => {
      const r = byId.get(p.residentId);
      return {
        package: toGraphQL(p, hide),
        daysWaiting: days,
        stage: forgottenStage(days),
        returnDate: returnDate(p.createdAt),
        reminderCount: p.reminderCount ?? 0,
        lastReminderAt: p.lastReminderAt ?? null,
        residentPhone: r?.phone ?? null,
        residentHasApp: !!r?.pushToken,
      };
    });
}

// ─── Mutation.parsePackageDictation ──────────────────────────────────────
//
// The guard dictates the package ("Amazon para Ana Torres, torre A, depto mil
// tres"); speech-to-text happens on the phone and only the text arrives here.
// Claude extracts the fields; the app then matches the resident exactly as it
// does for a scanned label (same OCRResult shape).

// Claude Haiku 4.5 through a Bedrock cross-region inference profile (enabled
// on this account). Override with DICTATION_MODEL_ID without a code change.
const DICTATION_MODEL_ID = process.env.DICTATION_MODEL_ID || "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const KNOWN_CARRIERS = [
  "Amazon", "Mercado Libre", "Mercado Envíos", "DHL", "FedEx", "Estafeta", "UPS",
  "99 Minutos", "Paquetexpress", "Correos de México", "Moova", "J&T Express",
  "iVoy", "Shein", "Temu", "Liverpool", "Coppel", "Walmart", "Rappi", "Uber", "DiDi",
];
const bedrock = new AnthropicBedrock({ awsRegion: process.env.AWS_REGION || "us-east-2" });

const DICTATION_TOOL = {
  name: "fill_package_form",
  description: "Llena el formulario de registro del paquete con los datos que dictó el guardia.",
  strict: true,
  input_schema: {
    type: "object" as const,
    properties: {
      carrier: { type: ["string", "null"], description: "Paquetería o tienda que entregó el paquete" },
      recipientName: { type: ["string", "null"], description: "Nombre de la persona a quien va dirigido" },
      towerName: { type: ["string", "null"], description: "Torre o edificio, usando el nombre exacto de la lista si coincide" },
      unitNumber: { type: ["string", "null"], description: "Número de departamento, solo dígitos y letras (p. ej. 1003, 304B)" },
      trackingNumber: { type: ["string", "null"], description: "Número de guía, solo si se dictó completo y claro" },
    },
    required: ["carrier", "recipientName", "towerName", "unitNumber", "trackingNumber"],
    additionalProperties: false,
  },
};

async function parsePackageDictation(
  event: AppSyncResolverEvent<{ buildingId: string; text: string }>,
) {
  // Staff of this building: enforced by POLICY in the handler.
  const { buildingId } = event.arguments;
  const text = (event.arguments.text || "").replace(/\s+/g, " ").trim();
  if (text.length < 3) throw new ValidationError("No escuchamos nada. Intenta dictar de nuevo.");
  if (text.length > 600) throw new ValidationError("El dictado es demasiado largo.");

  // Tower names of this building so "torre dublín" maps to the real name.
  const towers = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "TWR#" },
      ProjectionExpression: "#n",
      ExpressionAttributeNames: { "#n": "name" },
    }),
  );
  const towerNames = ((towers.Items as { name?: string }[]) || []).map((t) => t.name).filter(Boolean);

  const system = [
    "Eres el asistente de recepción de paquetes de un edificio residencial en México.",
    "Un guardia dictó en voz alta los datos de un paquete; recibes la transcripción automática, que puede tener errores de reconocimiento de voz.",
    "Extrae los datos y llama a fill_package_form. Reglas:",
    "- Convierte números dichos con palabras a dígitos: \"mil tres\" → 1003, \"tres cero cuatro\" → 304, \"ciento dos\" → 102, \"doce b\" → 12B.",
    `- Torres de este edificio: ${towerNames.length ? towerNames.join(", ") : "(sin torres registradas)"}. Si el guardia menciona una, usa el nombre exacto de la lista aunque la haya pronunciado distinto.`,
    `- Paqueterías comunes: ${KNOWN_CARRIERS.join(", ")}. Corrige la ortografía si la transcripción la escribió mal (\"de hache ele\" → DHL, \"mercado libre\" → Mercado Libre).`,
    "- Escribe el nombre del destinatario con mayúscula inicial en cada palabra.",
    "- El número de guía solo si se dictó completo; si no estás seguro, déjalo en null.",
    "- Usa null para cualquier dato que no se haya mencionado. No inventes datos.",
  ].join("\n");

  let fields: Record<string, string | null> = {};
  try {
    const response = await bedrock.messages.create({
      model: DICTATION_MODEL_ID,
      max_tokens: 1024,
      system,
      tools: [DICTATION_TOOL],
      tool_choice: { type: "tool", name: DICTATION_TOOL.name },
      messages: [{ role: "user", content: `Transcripción del dictado:\n"""${text}"""` }],
    });
    if (response.stop_reason === "refusal") {
      throw new ValidationError("No pudimos interpretar el dictado. Llena los campos a mano.");
    }
    for (const block of response.content) {
      if (block.type === "tool_use" && block.name === DICTATION_TOOL.name) {
        fields = block.input as Record<string, string | null>;
      }
    }
  } catch (e) {
    if (e instanceof ValidationError) throw e;
    console.error("parsePackageDictation: Bedrock call failed", e);
    throw new ValidationError("No pudimos interpretar el dictado. Intenta de nuevo o llena los campos a mano.");
  }

  const clean = (v: unknown, max = 80) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  const out = {
    suggestedCarrier: clean(fields.carrier, 40),
    suggestedName: clean(fields.recipientName),
    suggestedTowerName: clean(fields.towerName, 40),
    suggestedUnitNumber: clean(fields.unitNumber, 12)?.replace(/[^0-9A-Za-z-]/g, "") || null,
    suggestedTrackingNumber: clean(fields.trackingNumber, 40)?.replace(/\s+/g, "") || null,
  };
  return {
    ...out,
    nameCandidates: [],
    // The app matches residents against rawText tokens; include the
    // normalized fields so "mil tres" still matches unit 1003.
    rawText: [text, out.suggestedName, out.suggestedTowerName, out.suggestedUnitNumber].filter(Boolean).join(" "),
    confidence: null,
  };
}

// ─── Query.pendingPickupSnapshot ──────────────────────────────────────────
//
// Everything the guard's phone needs to hand over packages without connection:
// all units with pending packages, their residents and app-account status.
// Refreshed by the app whenever it is online.

async function pendingPickupSnapshot(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);
  const [all, residents, active] = await Promise.all([
    pendingPackages(buildingId),
    listBuildingResidents(buildingId),
    activeAccountKeys(),
  ]);
  const byUnit = new Map<string, PackageItem[]>();
  for (const p of all) byUnit.set(p.unitId, [...(byUnit.get(p.unitId) || []), p]);
  const hide = isGuardOnly(event);
  return [...byUnit.entries()]
    .map(([unitId, pkgs]) => {
      const unitResidents = residents.filter((r) => r.unitId === unitId);
      pkgs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return {
        unitId,
        towerId: pkgs[0].towerId,
        towerName: pkgs[0].towerName ?? null,
        unitNumber: pkgs[0].unitNumber ?? null,
        hasActiveAccount: unitResidents.some((r) => isActiveIn(active, r)),
        residentNames: unitResidents.map((r) => r.fullName),
        packages: pkgs.map((p) => toGraphQL(p, hide)),
      };
    })
    .sort((a, b) => `${a.towerName} ${a.unitNumber}`.localeCompare(`${b.towerName} ${b.unitNumber}`));
}

// ─── Residents without the app: manual notice (intercom / in person) ─────────
//
// No push token → nobody told the resident their package arrived (SMS is not
// available). The guard sees these packages in "Por avisar", tells the
// resident by intercom or in person, and records it. A package shows up again
// as a reminder when the last notice is older than NOTICE_REMIND_HOURS.

const NOTICE_REMIND_HOURS = 24;
const NOTICE_VIA = new Set(["INTERFON", "PRESENCIAL", "LLAMADA", "NOTA", "WHATSAPP"]);

async function listPackagesToNotice(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireStaff(event, buildingId);
  const [pending, residents] = await Promise.all([pendingPackages(buildingId), listBuildingResidents(buildingId)]);
  const byId = new Map(residents.map((r) => [r.id, r]));
  const hide = isGuardOnly(event);
  const remindBefore = Date.now() - NOTICE_REMIND_HOURS * 3600_000;
  return pending
    .filter((p) => {
      const r = byId.get(p.residentId);
      if (r?.pushToken) return false; // the app already told them
      return !p.noticeAt || Date.parse(p.noticeAt) < remindBefore;
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((p) => ({
      package: toGraphQL(p, hide),
      residentPhone: byId.get(p.residentId)?.phone ?? null,
      daysWaiting: Math.floor((Date.now() - Date.parse(p.createdAt)) / 86400_000),
      reminder: !!p.noticeAt,
    }));
}

async function markPackageNoticed(
  event: AppSyncResolverEvent<{ buildingId: string; packageIds: string[]; via: string }>,
) {
  const { buildingId, packageIds, via } = event.arguments;
  await requireStaff(event, buildingId);
  if (!NOTICE_VIA.has(via)) throw new ValidationError("Medio de aviso inválido");
  if (!packageIds?.length || packageIds.length > 50) throw new ValidationError("packageIds: 1–50");
  const by = actorName(event);
  const at = new Date().toISOString();
  for (const id of packageIds) {
    try {
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: PK.building(buildingId), SK: SK.package(id) },
          UpdateExpression: "SET noticeVia = :v, noticeAt = :a, noticeBy = :b",
          ConditionExpression: "attribute_exists(SK) AND #s IN (:r, :n)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":v": via, ":a": at, ":b": by, ":r": PackageStatus.RECIBIDO, ":n": PackageStatus.NOTIFICADO },
        }),
      );
    } catch (e: any) {
      // Delivered meanwhile → nothing to notice; keep going with the rest.
      if (e?.name !== "ConditionalCheckFailedException") throw e;
    }
  }
  return true;
}

export const handler = withErrorLog("packages", run);
