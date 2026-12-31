/**
 * UrbantIA — visitors-resolver Lambda Handler
 *
 * Multi-resolver for visitor check-in / check-out and the virtual badge.
 *
 * Staff (guardias/admins): checkInVisit, checkOutVisit, listActiveVisits,
 *                          verifyVisitPass, redeemVisitPass, admitGroupPass, listGroupPasses
 * Residents:               createVisitPass, listMyVisitPasses, cancelVisitPass
 * Public (API key):        getVisitBadge, getVisitPass ← visitor's phone, no login
 *
 * Visit passes: a resident pre-authorizes a visitor for a date window
 * (single entry or unlimited). STAFF passes (household staff) also carry
 * weekdays + hours; GUEST passes are short-stay guests (Airbnb-style). The visitor gets a link/QR; the guard scans it,
 * verifyVisitPass shows who it is for, and redeemVisitPass creates the Visit
 * (same as a manual check-in) and hands back the badge.
 *
 * A visit is identified publicly by an unguessable `badgeToken` (UUID). The
 * guard's app shows a QR encoding the badge URL; the visitor scans it to open
 * the virtual badge web page (getVisitBadge), which renders name + department
 * and a second QR the guard scans on the way out (checkOutVisit).
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";

const sns = new SNSClient({});
import { TABLE_NAME, PK, SK, GSI1, GSI2, GSI3, GSI_NAMES } from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  VisitItem,
  VisitPassItem,
  UnitItem,
  ResidentItem,
  BuildingItem,
  CheckInVisitInput,
  CreateVisitPassInput,
} from "../shared/types.js";
import { VisitStatus, VisitPassStatus } from "../shared/types.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { actorName, generateId, now } from "../shared/utils.js";
import { authorize, inModule, requireStaffOf, type Policy } from "../shared/authz.js";

import { withErrorLog } from "../shared/errlog.js";
const TZ = "America/Mexico_City";
/** Longest window a resident may open a pass for. */
const MAX_PASS_DAYS = 31;
/** Active (non-revoked, non-expired) passes a resident may hold at once. */
const MAX_ACTIVE_PASSES = 30;
/** Household staff passes can last a year (they are revoked when the person leaves). */
const MAX_STAFF_PASS_DAYS = 366;
/** `validUntil` of a pass with no end date; it stops working when the resident cancels it. */
export const NO_END_DATE = "2099-12-31";
/** Offline entries replayed later: how old the real time may be. */
const MAX_OFFLINE_AGE_MS = 72 * 3600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const PASS_KINDS = ["INDIVIDUAL", "GROUP", "STAFF", "GUEST"];
const DAY_NAMES = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
/** Staff may arrive a little early. */
const EARLY_MIN = 15;
/** Group (event) passes: guest cap and people per scan. */
const MAX_GROUP_GUESTS = 1000;
const MAX_GUESTS_PER_SCAN = 50;

// ─── auth helpers (mirror amenities-resolver) ────────────────────────────────
function callerGroups(event: AppSyncResolverEvent): string[] {
  const id = (event.identity || {}) as { groups?: string[]; claims?: Record<string, unknown> };
  if (Array.isArray(id.groups)) return id.groups;
  const c = id.claims?.["cognito:groups"];
  if (Array.isArray(c)) return c as string[];
  if (typeof c === "string") return c.split(",");
  return [];
}
function isStaff(event: AppSyncResolverEvent): boolean {
  const groups = callerGroups(event);
  return groups.includes("guardias") || groups.includes("admins");
}
function claim(event: AppSyncResolverEvent, name: string): string | undefined {
  const v = (event.identity?.claims || {})[name];
  return typeof v === "string" && v ? v : undefined;
}
/** Resident identity from the Cognito token — never trust client-sent ids. */
function requireResident(event: AppSyncResolverEvent): { buildingId: string; residentId: string } {
  const buildingId = claim(event, "custom:buildingId");
  const residentId = claim(event, "custom:residentId");
  if (!callerGroups(event).includes("residentes") || !buildingId || !residentId) {
    throw new Error("Unauthorized: this operation requires a resident account linked to a unit");
  }
  return { buildingId, residentId };
}
/** Guard of that building or one of its admins (membership). */
async function requireSameBuilding(event: AppSyncResolverEvent, buildingId: string): Promise<void> {
  await requireStaffOf(event, buildingId);
}

// Who may call each field (deny by default — see shared/authz.ts).
const POLICY: Policy = inModule("VISITS", {
  getVisitPass: "public", // visitor's pass page, random token
  getVisitBadge: "public", // visitor's badge page, random token
  createVisitPass: "authenticated", // residents: own; staff: for a resident of their building
  listMyVisitPasses: "resident",
  cancelVisitPass: "resident",
  // Looked up by token: the handler checks the pass/visit's building.
  verifyVisitPass: "authenticated",
  redeemVisitPass: "authenticated",
  admitGroupPass: "authenticated",
  checkOutVisit: "authenticated",
  checkInVisit: "staff",
  listExpectedVisits: "staff",
  listOfflinePasses: "staff",
  listActiveVisits: "staff",
  listGroupPasses: "staff",
});

// ─── dates (building timezone) ───────────────────────────────────────────
const YMD = /^\d{4}-\d{2}-\d{2}$/;
function todayLocal(when: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(when);
}
/** Weekday (0 = domingo) and "HH:mm" in the building timezone. */
function clockLocal(when: Date = new Date()): { dow: number; hm: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(when);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { dow, hm: `${get("hour")}:${get("minute")}` };
}
const hmMinutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/** "lun, mié y vie de 08:00 a 16:00" */
export function scheduleLabel(p: Pick<VisitPassItem, "days" | "startTime" | "endTime">): string {
  const days = [...(p.days ?? [])].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)); // lunes primero
  const all = days.length === 7;
  const weekdays = days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d));
  const names = days.map((d) => DAY_NAMES[d]);
  const dayTxt = all ? "todos los días" : weekdays ? "lunes a viernes" : names.length > 1 ? `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}` : names.join("");
  return `${dayTxt}${p.startTime && p.endTime ? ` de ${p.startTime} a ${p.endTime}` : ""}`;
}
/** Is `when` inside the pass's weekly schedule? Passes without one always are. */
function inSchedule(p: Pick<VisitPassItem, "days" | "startTime" | "endTime">, when: Date): boolean {
  if (!p.days?.length) return true;
  const { dow, hm } = clockLocal(when);
  if (!p.days.includes(dow)) return false;
  if (!p.startTime || !p.endTime) return true;
  const m = hmMinutes(hm);
  return m >= hmMinutes(p.startTime) - EARLY_MIN && m <= hmMinutes(p.endTime);
}
/** Real time of an offline entry (bounded), or now. */
function entryTime(at?: string | null): Date {
  if (!at) return new Date();
  const t = Date.parse(at);
  if (!Number.isFinite(t)) throw new ValidationError("Fecha inválida");
  const age = Date.now() - t;
  if (age > MAX_OFFLINE_AGE_MS) throw new ValidationError("Esta entrada sin conexión es demasiado antigua para registrarse");
  return age < -5 * 60_000 ? new Date() : new Date(t); // clock skew: never in the future
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

type PassState = "VALID" | "NOT_YET" | "EXPIRED" | "USED_UP" | "REVOKED" | "OFF_SCHEDULE";
export function passState(
  p: Pick<VisitPassItem, "status" | "validFrom" | "validUntil" | "maxUses" | "uses" | "days" | "startTime" | "endTime">,
  when: Date = new Date(),
): PassState {
  const today = todayLocal(when);
  if (p.status === VisitPassStatus.REVOKED) return "REVOKED";
  if (p.maxUses != null && p.uses >= p.maxUses) return "USED_UP";
  if (today > p.validUntil) return "EXPIRED";
  if (today < p.validFrom) return "NOT_YET";
  if (!inSchedule(p, when)) return "OFF_SCHEDULE";
  return "VALID";
}
/** Today is one of the pass's days (it may be expected later today). */
function scheduledToday(p: Pick<VisitPassItem, "days">, when: Date = new Date()): boolean {
  return !!p.days?.length && p.days.includes(clockLocal(when).dow);
}

// ─── mappers ─────────────────────────────────────────────────────────────
function visitOut(v: VisitItem) {
  return {
    id: v.id,
    buildingId: v.buildingId,
    visitorName: v.visitorName,
    towerId: v.towerId,
    towerName: v.towerName ?? null,
    unitId: v.unitId,
    unitNumber: v.unitNumber ?? null,
    residentId: v.residentId ?? null,
    status: v.status,
    badgeToken: v.badgeToken,
    checkInAt: v.checkInAt,
    checkOutAt: v.checkOutAt ?? null,
    registeredBy: v.registeredBy,
    checkedInByName: (v as any).checkedInByName ?? null,
    checkedOutByName: (v as any).checkedOutByName ?? null,
    residentNotified: (v as VisitItem & { residentNotified?: boolean }).residentNotified ?? null,
  };
}
function passOut(p: VisitPassItem) {
  return {
    id: p.id,
    buildingId: p.buildingId,
    residentId: p.residentId,
    residentName: p.residentName ?? null,
    towerName: p.towerName ?? null,
    unitNumber: p.unitNumber ?? null,
    visitorName: p.visitorName,
    notes: p.notes ?? null,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    maxUses: p.maxUses ?? null,
    uses: p.uses,
    lastUsedAt: p.lastUsedAt ?? null,
    status: p.status,
    state: passState(p),
    passToken: p.passToken,
    createdAt: p.createdAt,
    createdByStaff: (p as any).createdByStaff ?? null,
    kind: p.kind ?? "INDIVIDUAL",
    days: p.days ?? null,
    startTime: p.startTime ?? null,
    endTime: p.endTime ?? null,
  };
}

function staffName(event: AppSyncResolverEvent): string {
  return actorName(event as any);
}
/** Public payload: what the visitor needs to see — no resident name or ids. */
function passPublicOut(p: VisitPassItem, buildingName: string | null) {
  return {
    visitorName: p.visitorName,
    buildingName,
    towerName: p.towerName ?? null,
    unitNumber: p.unitNumber ?? null,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    maxUses: p.maxUses ?? null,
    uses: p.uses,
    state: passState(p),
    passToken: p.passToken,
    kind: p.kind ?? "INDIVIDUAL",
    days: p.days ?? null,
    startTime: p.startTime ?? null,
    endTime: p.endTime ?? null,
  };
}
function badgeOut(v: VisitItem) {
  return {
    visitorName: v.visitorName,
    towerName: v.towerName ?? null,
    unitNumber: v.unitNumber ?? null,
    status: v.status,
    badgeToken: v.badgeToken,
  };
}

const run = async (event: AppSyncResolverEvent) => {
  const field = event.info.fieldName;

  await authorize(event, POLICY);

  switch (field) {
    case "createVisitPass":
      return createVisitPass(event as AppSyncResolverEvent<{ input: CreateVisitPassInput }>);
    case "listMyVisitPasses":
      return listMyVisitPasses(event);
    case "cancelVisitPass":
      return cancelVisitPass(event as AppSyncResolverEvent<{ passId: string }>);
    case "getVisitPass":
      return getVisitPass(event as AppSyncResolverEvent<{ token: string }>);
    case "verifyVisitPass":
      return verifyVisitPass(event as AppSyncResolverEvent<{ token: string }>);
    case "listGroupPasses":
      return listGroupPasses(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "admitGroupPass":
      return admitGroupPass(event as AppSyncResolverEvent<GroupArgs>);
    case "redeemVisitPass":
      return redeemVisitPass(event as AppSyncResolverEvent<RedeemArgs>);
    case "checkInVisit":
      return checkInVisit(event as AppSyncResolverEvent<{ input: CheckInVisitInput }>);
    case "checkOutVisit":
      return checkOutVisit(event as AppSyncResolverEvent<{ token: string; at?: string }>);
    case "listExpectedVisits":
      return listExpectedVisits(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "listOfflinePasses":
      return listOfflinePasses(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "listActiveVisits":
      return listActiveVisits(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "getVisitBadge":
      return getVisitBadge(event as AppSyncResolverEvent<{ token: string }>);
    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// VISITS
// ═══════════════════════════════════════════════════════════════════════════

/** Resolve a visit by its public badge token via GSI3. */
async function findByToken(token: string): Promise<VisitItem | undefined> {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI3,
      KeyConditionExpression: "gsi3pk = :pk",
      ExpressionAttributeValues: { ":pk": GSI3.visitBadge(token).gsi3pk },
      Limit: 1,
    }),
  );
  return (r.Items?.[0] as VisitItem | undefined) ?? undefined;
}

async function checkInVisit(event: AppSyncResolverEvent<{ input: CheckInVisitInput }>) {
  const { input } = event.arguments;
  if (!input.visitorName?.trim()) throw new ValidationError("Escribe el nombre.");
  if (!input.towerId || !input.unitId) throw new ValidationError("Elige la torre y el departamento.");

  // Denormalize tower/unit names for display on the badge and admin list.
  const unitRes = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(input.buildingId), SK: SK.unit(input.unitId) },
    }),
  );
  const unit = unitRes.Item as UnitItem | undefined;

  // Offline replay: same clientId → same visit (no duplicates on retry).
  const offline = offlineIds(input);
  if (offline) {
    const prev = await getVisit(input.buildingId, offline.id);
    if (prev) return visitOut(prev);
  }

  const item = await createVisit({
    buildingId: input.buildingId,
    visitorName: input.visitorName.trim(),
    towerId: input.towerId,
    towerName: unit?.towerName,
    unitId: input.unitId,
    unitNumber: unit?.number,
    residentId: input.residentId,
    registeredBy: event.identity?.sub ?? "unknown",
    checkedInByName: staffName(event),
    ...(offline ?? {}),
  });
  return visitOut(item);
}

/** Validated ids/time for an entry recorded offline on the guard's phone. */
function offlineIds(x: { clientId?: string | null; at?: string | null; badgeToken?: string | null }) {
  if (!x.clientId) return null;
  if (!UUID.test(x.clientId)) throw new ValidationError("clientId inválido");
  if (x.badgeToken && !UUID.test(x.badgeToken)) throw new ValidationError("badgeToken inválido");
  return { id: x.clientId, at: entryTime(x.at).toISOString(), badgeToken: x.badgeToken || undefined };
}

async function getVisit(buildingId: string, id: string): Promise<VisitItem | undefined> {
  const r = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.visit(id) } }));
  return r.Item as VisitItem | undefined;
}

/** Persist an ACTIVE visit and notify the resident (shared by manual check-in and pass redemption). */
async function createVisit(v: {
  buildingId: string;
  visitorName: string;
  towerId: string;
  towerName?: string;
  unitId: string;
  unitNumber?: string;
  residentId?: string;
  registeredBy: string;
  checkedInByName?: string;
  passId?: string;
  /** Offline replay: visit id, real check-in time and the badge token shown on the guard's phone. */
  id?: string;
  at?: string;
  badgeToken?: string;
}): Promise<VisitItem> {
  const id = v.id ?? generateId();
  const badgeToken = v.badgeToken ?? generateId();
  const ts = v.at ?? now();
  // An entry synced long after it happened: telling the resident now would mislead.
  const stale = Date.now() - Date.parse(ts) > 10 * 60_000;

  const item: VisitItem = {
    PK: PK.building(v.buildingId),
    SK: SK.visit(id),
    ...GSI2.visitByBuilding(v.buildingId, ts),
    ...GSI3.visitBadge(badgeToken),
    entityType: "VISIT",
    id,
    buildingId: v.buildingId,
    visitorName: v.visitorName,
    towerId: v.towerId,
    towerName: v.towerName,
    unitId: v.unitId,
    unitNumber: v.unitNumber,
    residentId: v.residentId,
    status: VisitStatus.ACTIVE,
    badgeToken,
    checkInAt: ts,
    registeredBy: v.registeredBy,
    passId: v.passId,
    ...(v.checkedInByName ? { checkedInByName: v.checkedInByName } : {}),
  } as VisitItem;

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
      // Offline ids come from the phone: never overwrite an existing visit.
      ...(v.id ? { ConditionExpression: "attribute_not_exists(SK)" } : {}),
    }),
  );

  // Notify every resident of the unit (fire-and-forget). If none of them has
  // the app, the guard is told to confirm by intercom.
  (item as VisitItem & { residentNotified?: boolean }).residentNotified = stale ? false : await notifyUnit(item);

  return item;
}

async function notifyUnit(item: VisitItem): Promise<boolean> {
  const residents: ResidentItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :pfx)",
        FilterExpression: "unitId = :u",
        ExpressionAttributeValues: { ":pk": PK.building(item.buildingId), ":pfx": "RES#", ":u": item.unitId },
        ExclusiveStartKey: lastKey,
      }),
    );
    residents.push(...((r.Items as ResidentItem[]) ?? []));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  const reachable = residents.filter((r) => r.pushToken);
  if (process.env.NOTIFICATION_TOPIC_ARN) {
    for (const r of reachable) {
      try {
        await sns.send(
          new PublishCommand({
            TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
            Subject: "UrbantIA:VISIT_CHECKIN",
            Message: JSON.stringify({
              type: "VISIT_CHECKIN",
              buildingId: item.buildingId,
              residentId: r.id,
              visitorName: item.visitorName,
              towerName: item.towerName,
              unitNumber: item.unitNumber,
            }),
          }),
        );
      } catch (err) {
        console.error("[visitors] VISIT_CHECKIN publish failed:", err);
      }
    }
  }
  return reachable.length > 0;
}

async function checkOutVisit(event: AppSyncResolverEvent<{ token: string; at?: string }>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");

  const visit = await findByToken(token);
  if (!visit) throw new NotFoundError("Visit", token);
  await requireSameBuilding(event, visit.buildingId);
  if (visit.status === VisitStatus.ENDED) return visitOut(visit); // idempotent

  // Offline replay: the real exit time (never before the check-in).
  let ts = event.arguments.at ? entryTime(event.arguments.at).toISOString() : now();
  if (ts < visit.checkInAt) ts = visit.checkInAt;
  // Remove the GSI2 keys so the visit drops out of the "active" list, and flip
  // status. The GSI3 badge lookup is preserved so the badge still resolves.
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: visit.PK, SK: visit.SK },
      UpdateExpression: "SET #s = :ended, checkOutAt = :ts, checkedOutByName = :by REMOVE gsi2pk, gsi2sk",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":ended": VisitStatus.ENDED, ":ts": ts, ":by": staffName(event) },
      ReturnValues: "ALL_NEW",
    }),
  );
  return visitOut(r.Attributes as VisitItem);
}

async function listActiveVisits(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI2,
      KeyConditionExpression: "gsi2pk = :pk",
      ExpressionAttributeValues: { ":pk": GSI2.visitByBuilding(buildingId, "").gsi2pk },
      ScanIndexForward: false, // newest check-ins first
    }),
  );
  return { items: (r.Items as VisitItem[]).map(visitOut), nextToken: null };
}

async function getVisitBadge(event: AppSyncResolverEvent<{ token: string }>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");
  const visit = await findByToken(token);
  if (!visit) throw new NotFoundError("Visit", token);
  return badgeOut(visit);
}

// ═══════════════════════════════════════════════════════════════════════════
// VISIT PASSES
// ═══════════════════════════════════════════════════════════════════════════

async function findPassByToken(token: string): Promise<VisitPassItem | undefined> {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI3,
      KeyConditionExpression: "gsi3pk = :pk",
      ExpressionAttributeValues: { ":pk": GSI3.visitPass(token).gsi3pk },
      Limit: 1,
    }),
  );
  return (r.Items?.[0] as VisitPassItem | undefined) ?? undefined;
}

async function queryMyPasses(residentId: string): Promise<VisitPassItem[]> {
  const out: VisitPassItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI1,
        KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :pfx)",
        ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":pfx": "PASS#" },
        ScanIndexForward: false, // newest first
        ExclusiveStartKey: lastKey,
      }),
    );
    out.push(...((r.Items as VisitPassItem[]) ?? []));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  return out;
}

async function createVisitPass(event: AppSyncResolverEvent<{ input: CreateVisitPassInput }>) {
  const { input } = event.arguments;
  // Residents create passes for themselves. Staff create them on behalf of a
  // resident who called the guardhouse / office (residents without the app).
  let buildingId: string, residentId: string;
  const byStaff = isStaff(event);
  if (byStaff) {
    if (!input.buildingId || !input.residentId) throw new ValidationError("Elige al residente.");
    await requireSameBuilding(event, input.buildingId);
    buildingId = input.buildingId;
    residentId = input.residentId;
  } else {
    ({ buildingId, residentId } = requireResident(event));
  }

  const visitorName = input.visitorName?.trim();
  if (!visitorName) throw new ValidationError("Escribe el nombre.");
  if (visitorName.length > 80) throw new ValidationError("El nombre es demasiado largo.");
  const notes = input.notes?.trim() || undefined;
  if (notes && notes.length > 200) throw new ValidationError("La nota es demasiado larga.");
  if (!YMD.test(input.validFrom) || !YMD.test(input.validUntil)) {
    throw new ValidationError("Las fechas del pase no son válidas.");
  }
  const today = todayLocal();
  if (input.validFrom < today) throw new ValidationError("La fecha de inicio ya pasó.");
  if (input.validUntil < input.validFrom) throw new ValidationError("La fecha final debe ser igual o posterior a la de inicio.");
  if (input.kind && !PASS_KINDS.includes(input.kind)) throw new ValidationError("Tipo de pase inválido");
  const group = input.kind === "GROUP";
  const staffPass = input.kind === "STAFF";
  const maxDays = staffPass ? MAX_STAFF_PASS_DAYS : MAX_PASS_DAYS;
  const noEnd = input.validUntil === NO_END_DATE;
  if (noEnd && group) throw new ValidationError("Un evento necesita fecha de fin.");
  if (!noEnd && daysBetween(input.validFrom, input.validUntil) >= maxDays) {
    throw new ValidationError(`Un pase puede durar como máximo ${maxDays} días`);
  }
  // Household staff: weekdays + hours (unlimited entries inside that schedule).
  let schedule: { days: number[]; startTime: string; endTime: string } | null = null;
  if (staffPass) {
    const days = [...new Set((input.days ?? []).map((d) => Math.floor(Number(d))))].filter((d) => d >= 0 && d <= 6).sort();
    if (!days.length) throw new ValidationError("Elige al menos un día de la semana");
    if (!input.startTime || !input.endTime || !HM.test(input.startTime) || !HM.test(input.endTime)) {
      throw new ValidationError("Indica el horario de entrada y salida (HH:mm)");
    }
    if (hmMinutes(input.endTime) <= hmMinutes(input.startTime)) {
      throw new ValidationError("La hora de salida debe ser después de la de entrada");
    }
    schedule = { days, startTime: input.startTime, endTime: input.endTime };
  } else if (input.days?.length || input.startTime || input.endTime) {
    throw new ValidationError("Solo los pases de personal de servicio llevan horario");
  }
  const maxUses = staffPass || input.maxUses == null ? null : Math.floor(input.maxUses);
  const cap = group ? MAX_GROUP_GUESTS : 100;
  if (maxUses != null && (maxUses < 1 || maxUses > cap)) {
    throw new ValidationError(
      group
        ? `El número de invitados debe estar entre 1 y ${MAX_GROUP_GUESTS}, o vacío para sin límite`
        : "Las entradas deben ser entre 1 y 100, o vacío para sin límite.",
    );
  }

  const existing = await queryMyPasses(residentId);
  const live = existing.filter((p) => ["VALID", "NOT_YET", "OFF_SCHEDULE"].includes(passState(p)));
  if (live.length >= MAX_ACTIVE_PASSES) {
    throw new ValidationError(`Tienes ${MAX_ACTIVE_PASSES} pases activos, el máximo. Cancela alguno primero.`);
  }

  const resRes = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  const resident = resRes.Item as ResidentItem | undefined;
  if (!resident) throw new NotFoundError("Resident", residentId);

  const id = generateId();
  const passToken = generateId();
  const ts = now();
  // Let DynamoDB purge the pass 30 days after it ends (without end date: after it is cancelled).
  const ttl = noEnd ? undefined : Math.floor(Date.parse(`${input.validUntil}T23:59:59-06:00`) / 1000) + 30 * 86400;

  const item: VisitPassItem = {
    PK: PK.building(buildingId),
    SK: SK.visitPass(id),
    ...GSI1.visitPassByResident(residentId, ts),
    ...GSI3.visitPass(passToken),
    entityType: "VISIT_PASS",
    id,
    buildingId,
    residentId,
    residentName: resident.fullName,
    towerId: resident.towerId,
    towerName: resident.towerName,
    unitId: resident.unitId,
    unitNumber: resident.unitNumber,
    visitorName,
    notes,
    validFrom: input.validFrom,
    validUntil: input.validUntil,
    // Unlimited passes omit the attribute so the redeem condition is simple.
    ...(maxUses != null ? { maxUses } : {}),
    uses: 0,
    status: VisitPassStatus.ACTIVE,
    passToken,
    createdAt: ts,
    ...(ttl ? { ttl } : {}),
    ...(byStaff ? { createdByStaff: staffName(event) } : {}),
    ...(input.kind && input.kind !== "INDIVIDUAL" ? { kind: input.kind as VisitPassItem["kind"] } : {}),
    ...(schedule ?? {}),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return passOut(item);
}

/** Passes valid today in the building: the guard's "visitas esperadas" list. */
async function buildingPasses(buildingId: string): Promise<VisitPassItem[]> {
  const out: VisitPassItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :pfx)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":pfx": "PASS#" },
        ExclusiveStartKey: lastKey,
      }),
    );
    out.push(...((r.Items as VisitPassItem[]) ?? []));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  return out;
}

async function listExpectedVisits(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireSameBuilding(event, buildingId);
  const when = new Date();
  return (await buildingPasses(buildingId))
    .filter((p) => {
      const st = passState(p, when);
      // Household staff due later today also show up (with their hours).
      return st === "VALID" || (st === "OFF_SCHEDULE" && scheduledToday(p, when));
    })
    .sort((a, b) => a.visitorName.localeCompare(b.visitorName))
    .map(passOut);
}

/**
 * Everything the guard's phone needs to validate passes without connection:
 * passes usable today or tomorrow (refreshed every few minutes while online).
 */
async function listOfflinePasses(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireSameBuilding(event, buildingId);
  const today = todayLocal();
  const tomorrow = todayLocal(new Date(Date.now() + 86400_000));
  return (await buildingPasses(buildingId))
    .filter(
      (p) =>
        p.status === VisitPassStatus.ACTIVE &&
        (p.maxUses == null || p.uses < p.maxUses) &&
        p.validUntil >= today &&
        p.validFrom <= tomorrow,
    )
    .map((p) => ({ ...passOut(p), residentName: p.residentName ?? null }));
}

async function listMyVisitPasses(event: AppSyncResolverEvent) {
  const { residentId } = requireResident(event);
  const items = await queryMyPasses(residentId);
  return { items: items.map(passOut), nextToken: null };
}

async function cancelVisitPass(event: AppSyncResolverEvent<{ passId: string }>) {
  const { buildingId, residentId } = requireResident(event);
  const { passId } = event.arguments;
  if (!passId) throw new ValidationError("El pase no es válido.");
  try {
    const r = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.visitPass(passId) },
        UpdateExpression: "SET #s = :revoked, #ttl = :ttl",
        // Only the owner may revoke their own pass.
        ConditionExpression: "attribute_exists(SK) AND residentId = :rid",
        ExpressionAttributeNames: { "#s": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":revoked": VisitPassStatus.REVOKED,
          ":rid": residentId,
          ":ttl": Math.floor(Date.now() / 1000) + 30 * 86400,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return passOut(r.Attributes as VisitPassItem);
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new NotFoundError("VisitPass", passId);
    }
    throw err;
  }
}

async function getVisitPass(event: AppSyncResolverEvent<{ token: string }>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");
  const pass = await findPassByToken(token);
  if (!pass) throw new NotFoundError("VisitPass", token);
  const b = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(pass.buildingId), SK: SK.meta } }),
  );
  return passPublicOut(pass, (b.Item as BuildingItem | undefined)?.name ?? null);
}

async function verifyVisitPass(event: AppSyncResolverEvent<{ token: string }>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");
  const pass = await findPassByToken(token);
  if (!pass) throw new NotFoundError("VisitPass", token);
  await requireSameBuilding(event, pass.buildingId);
  return passOut(pass);
}

type RedeemArgs = { token: string; clientId?: string; at?: string; badgeToken?: string };
type GroupArgs = { token: string; guests: number; guestName?: string; clientId?: string; at?: string };

async function redeemVisitPass(event: AppSyncResolverEvent<RedeemArgs>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");
  const pass = await findPassByToken(token);
  if (!pass) throw new NotFoundError("VisitPass", token);
  await requireSameBuilding(event, pass.buildingId);
  // Offline replay: validated at the moment it happened, applied once.
  const offline = offlineIds(event.arguments);
  const when = offline ? new Date(offline.at) : new Date();
  if (offline) {
    const prev = await getVisit(pass.buildingId, offline.id);
    if (prev) return visitOut(prev);
  }
  if (pass.kind === "GROUP") {
    // Older guard apps don't know group passes and call this: count one
    // person in. No active visit is created (nobody checks event guests out).
    const updated = await admitGuests(event, pass, 1, undefined, when);
    return {
      id: `${pass.id}-${updated.uses}`,
      buildingId: pass.buildingId,
      visitorName: `${pass.visitorName} · invitado ${updated.uses}${updated.maxUses != null ? ` de ${updated.maxUses}` : ""}`,
      towerId: pass.towerId,
      towerName: pass.towerName ?? null,
      unitId: pass.unitId,
      unitNumber: pass.unitNumber ?? null,
      residentId: pass.residentId,
      status: VisitStatus.ENDED,
      badgeToken: pass.passToken,
      checkInAt: updated.lastUsedAt ?? now(),
      checkOutAt: null,
      registeredBy: event.identity?.sub ?? "unknown",
      checkedInByName: staffName(event),
      checkedOutByName: null,
      residentNotified: true,
    };
  }

  const state = passState(pass, when);
  const reasons: Record<string, string> = {
    REVOKED: "El residente canceló este pase",
    USED_UP: "Este pase ya fue utilizado",
    EXPIRED: "Este pase ya venció",
    NOT_YET: `Este pase es válido a partir del ${pass.validFrom}`,
    OFF_SCHEDULE: `Fuera de horario: este pase es válido ${scheduleLabel(pass)}`,
  };
  if (state !== "VALID") throw new ValidationError(reasons[state]);

  // Atomically consume one use; guards against two guards scanning at once.
  const ts = offline?.at ?? now();
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pass.PK, SK: pass.SK },
        UpdateExpression: "SET uses = uses + :one, lastUsedAt = :ts",
        ConditionExpression: "#s = :active AND (attribute_not_exists(maxUses) OR uses < maxUses)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":one": 1, ":ts": ts, ":active": VisitPassStatus.ACTIVE },
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ValidationError("Este pase ya no es válido");
    }
    throw err;
  }

  const visit = await createVisit({
    buildingId: pass.buildingId,
    visitorName: pass.visitorName,
    towerId: pass.towerId,
    towerName: pass.towerName,
    unitId: pass.unitId,
    unitNumber: pass.unitNumber,
    residentId: pass.residentId,
    registeredBy: event.identity?.sub ?? "unknown",
    checkedInByName: staffName(event),
    passId: pass.id,
    ...(offline ?? {}),
  });
  return visitOut(visit);
}

// ─── Group (event) passes ──────────────────────────────────────────────────
//
// One QR for every guest. Each scan admits `guests` people at once (a couple,
// a family) and adds them to the pass's head count; no badge and no active
// visit is created, so the guard doesn't have to check 80 people out. Every
// admission is also logged (PENT#) for the admin, purged with the pass.

const GROUP_REASONS: Record<string, string> = {
  REVOKED: "El residente canceló este pase",
  USED_UP: "Ya entraron todos los invitados del evento",
  EXPIRED: "Este pase ya venció",
};

async function admitGroupPass(event: AppSyncResolverEvent<GroupArgs>) {
  const { token } = event.arguments;
  if (!token) throw new ValidationError("El código no es válido.");
  const guests = Math.floor(Number(event.arguments.guests));
  if (!Number.isFinite(guests) || guests < 1 || guests > MAX_GUESTS_PER_SCAN) {
    throw new ValidationError(`Registra entre 1 y ${MAX_GUESTS_PER_SCAN} personas por entrada`);
  }
  const guestName = event.arguments.guestName?.trim().slice(0, 80) || undefined;
  const pass = await findPassByToken(token);
  if (!pass) throw new NotFoundError("VisitPass", token);
  await requireSameBuilding(event, pass.buildingId);
  if (pass.kind !== "GROUP") throw new ValidationError("Este pase no es grupal");
  const offline = offlineIds(event.arguments);
  if (offline) {
    // Offline replay: a marker makes the admission count only once.
    try {
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: { PK: pass.PK, SK: `PENTX#${offline.id}`, entityType: "PASS_ENTRY_KEY", ...(pass.ttl ? { ttl: pass.ttl } : {}) },
          ConditionExpression: "attribute_not_exists(SK)",
        }),
      );
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") return passOut(pass);
      throw err;
    }
  }
  return passOut(await admitGuests(event, pass, guests, guestName, offline ? new Date(offline.at) : undefined));
}

/** Count `guests` people into a group pass (atomic, capped) and log the entry. */
async function admitGuests(
  event: AppSyncResolverEvent,
  pass: VisitPassItem,
  guests: number,
  guestName?: string,
  when: Date = new Date(),
): Promise<VisitPassItem> {

  const state = passState(pass, when);
  if (state === "NOT_YET") throw new ValidationError(`Este pase es válido a partir del ${pass.validFrom}`);
  if (state !== "VALID") throw new ValidationError(GROUP_REASONS[state] ?? "Este pase ya no es válido");
  if (pass.maxUses != null && pass.uses + guests > pass.maxUses) {
    const left = Math.max(pass.maxUses - pass.uses, 0);
    throw new ValidationError(left === 1 ? "Solo queda 1 lugar en este pase" : `Solo quedan ${left} lugares en este pase`);
  }

  const ts = Date.now() - when.getTime() > 60_000 ? when.toISOString() : now();
  let updated: VisitPassItem;
  try {
    const r = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pass.PK, SK: pass.SK },
        UpdateExpression: "SET uses = uses + :n, lastUsedAt = :ts",
        // Atomic: two guards scanning at once can't exceed the cap.
        // (maxUses never changes, so the limit is computed here: no arithmetic in conditions.)
        ConditionExpression:
          pass.maxUses != null ? "#s = :active AND uses <= :limit" : "#s = :active",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":n": guests,
          ":ts": ts,
          ":active": VisitPassStatus.ACTIVE,
          ...(pass.maxUses != null ? { ":limit": pass.maxUses - guests } : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    updated = r.Attributes as VisitPassItem;
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ValidationError("Ya no hay lugares suficientes en este pase");
    }
    throw err;
  }

  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: pass.PK,
          SK: `PENT#${pass.id}#${ts}#${generateId().slice(0, 8)}`,
          entityType: "PASS_ENTRY",
          passId: pass.id,
          guests,
          ...(guestName ? { guestName } : {}),
          admittedAt: ts,
          admittedBy: event.identity?.sub ?? "unknown",
          admittedByName: staffName(event),
          ...(pass.ttl ? { ttl: pass.ttl } : {}),
        },
      }),
    );
  } catch (err) {
    console.error("[visitors] group entry log failed:", err); // the count already moved
  }
  return updated;
}

/** Group passes of the building (not yet purged), newest event first. */
async function listGroupPasses(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  await requireSameBuilding(event, buildingId);
  const out: VisitPassItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :pfx)",
        FilterExpression: "kind = :g",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":pfx": "PASS#", ":g": "GROUP" },
        ExclusiveStartKey: lastKey,
      }),
    );
    out.push(...((r.Items as VisitPassItem[]) ?? []));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  return out.sort((a, b) => b.validFrom.localeCompare(a.validFrom)).map(passOut);
}

export const handler = withErrorLog("visitors", run, { checkInVisit: "visits", createVisitPass: "passes" });
