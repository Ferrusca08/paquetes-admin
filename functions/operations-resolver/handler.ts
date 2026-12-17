/**
 * UrbantIA — operations-resolver Lambda Handler
 *
 * Building operations: recurring service schedules (garbage, cleaning…),
 * staff shifts (who is on duty) and maintenance jobs.
 *
 * Admin-only:  all save / delete mutations and setMaintenanceStatus
 * Staff (admins, guardias): read everything for their building
 * Residents:   read only items marked visibleToResidents; maintenance cost is hidden
 */
import { GetCommand, PutCommand, QueryCommand, DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK } from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  ServiceScheduleItem,
  ShiftItem,
  MaintenanceItem,
  SaveServiceScheduleInput,
  SaveShiftInput,
  SaveMaintenanceInput,
} from "../shared/types.js";
import { ServiceCategory, StaffRole, MaintenanceStatus, MaintenancePriority } from "../shared/types.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { generateId, now } from "../shared/utils.js";

const TZ = "America/Mexico_City";

const ADMIN_ONLY = new Set([
  "saveServiceSchedule",
  "deleteServiceSchedule",
  "saveShift",
  "deleteShift",
  "saveMaintenance",
  "setMaintenanceStatus",
  "deleteMaintenance",
]);

// ─── auth helpers ──────────────────────────────────────────────────────────
function callerGroups(event: AppSyncResolverEvent): string[] {
  const id = (event.identity || {}) as { groups?: string[]; claims?: Record<string, unknown> };
  if (Array.isArray(id.groups)) return id.groups;
  const c = id.claims?.["cognito:groups"];
  if (Array.isArray(c)) return c as string[];
  if (typeof c === "string") return c.split(",");
  return [];
}
const isAdmin = (e: AppSyncResolverEvent) => callerGroups(e).includes("admins");
const isStaff = (e: AppSyncResolverEvent) => {
  const g = callerGroups(e);
  return g.includes("admins") || g.includes("guardias");
};

function requireAdmin(event: AppSyncResolverEvent): void {
  if (!isAdmin(event)) throw new Error("Unauthorized: this operation requires the 'admins' group");
}

/** Non-admins may only read the building stored on their own login. */
function requireBuildingAccess(event: AppSyncResolverEvent, buildingId: string): void {
  if (isAdmin(event)) return;
  const own = (event.identity?.claims || {})["custom:buildingId"];
  if (own !== buildingId) throw new Error("Unauthorized: you do not belong to this building");
}

// ─── validation helpers ────────────────────────────────────────────────────
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function checkTime(value: string | undefined, field: string, required = true): void {
  if (!value) {
    if (required) throw new ValidationError(`${field} is required`);
    return;
  }
  if (!HHMM.test(value)) throw new ValidationError(`${field} must be HH:MM`);
}
function checkDays(days: number[]): number[] {
  const clean = [...new Set(days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (clean.length === 0 || clean.length !== new Set(days).size)
    throw new ValidationError("days must be a non-empty list of weekdays 0-6");
  return clean;
}
function checkEnum<T extends string>(value: string, allowed: Record<string, T>, field: string): T {
  if (!Object.values(allowed).includes(value as T)) throw new ValidationError(`invalid ${field}`);
  return value as T;
}
const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** Current weekday (0=Sunday), minutes since midnight and date in the building timezone. */
function nowLocal(): { day: number; minutes: number; date: string } {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  const hour = Number(g("hour")) % 24;
  return {
    day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(g("weekday")),
    minutes: hour * 60 + Number(g("minute")),
    date: `${g("year")}-${g("month")}-${g("day")}`,
  };
}

export function isOnDuty(shift: Pick<ShiftItem, "days" | "startTime" | "endTime">, day: number, minutes: number): boolean {
  const start = toMin(shift.startTime);
  const end = toMin(shift.endTime);
  if (start === end) return shift.days.includes(day); // 24h shift
  if (start < end) return shift.days.includes(day) && minutes >= start && minutes < end;
  // crosses midnight: today's evening part, or the morning tail of yesterday's shift
  const yesterday = (day + 6) % 7;
  return (shift.days.includes(day) && minutes >= start) || (shift.days.includes(yesterday) && minutes < end);
}

// ─── mappers ─────────────────────────────────────────────────────────────
function scheduleOut(s: ServiceScheduleItem) {
  return {
    id: s.id,
    buildingId: s.buildingId,
    title: s.title,
    category: s.category,
    days: s.days,
    startTime: s.startTime,
    endTime: s.endTime ?? null,
    notes: s.notes ?? null,
    visibleToResidents: s.visibleToResidents,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
function shiftOut(s: ShiftItem) {
  return {
    id: s.id,
    buildingId: s.buildingId,
    personName: s.personName,
    role: s.role,
    phone: s.phone ?? null,
    guardId: s.guardId ?? null,
    days: s.days,
    startTime: s.startTime,
    endTime: s.endTime,
    notes: s.notes ?? null,
    visibleToResidents: s.visibleToResidents,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
function maintenanceOut(m: MaintenanceItem, showCost: boolean) {
  return {
    id: m.id,
    buildingId: m.buildingId,
    title: m.title,
    description: m.description ?? null,
    area: m.area ?? null,
    priority: m.priority,
    status: m.status,
    scheduledDate: m.scheduledDate,
    scheduledTime: m.scheduledTime ?? null,
    assignedTo: m.assignedTo ?? null,
    cost: showCost ? (m.cost ?? null) : null,
    visibleToResidents: m.visibleToResidents,
    completedAt: m.completedAt ?? null,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

// ─── data access ───────────────────────────────────────────────────────────
async function queryPrefix<T>(buildingId: string, prefix: string): Promise<T[]> {
  const items: T[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": prefix },
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...((r.Items ?? []) as T[]));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

async function getItem<T>(buildingId: string, sk: string, entity: string, id: string): Promise<T> {
  const r = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: sk } }));
  if (!r.Item) throw new NotFoundError(entity, id);
  return r.Item as T;
}

async function deleteItem(buildingId: string, sk: string, entity: string, id: string): Promise<string> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: sk },
        ConditionExpression: "attribute_exists(SK)",
      }),
    );
  } catch (e) {
    if ((e as { name?: string }).name === "ConditionalCheckFailedException") throw new NotFoundError(entity, id);
    throw e;
  }
  return id;
}

const byTime = (a: { startTime: string }, b: { startTime: string }) => a.startTime.localeCompare(b.startTime);

// ─── handler ───────────────────────────────────────────────────────────────
type Args = Record<string, any>;

export const handler = async (event: AppSyncResolverEvent<Args>) => {
  const field = event.info.fieldName;
  const args = event.arguments;
  if (ADMIN_ONLY.has(field)) requireAdmin(event);

  const buildingId: string | undefined = args.buildingId ?? args.input?.buildingId;
  if (!buildingId) throw new ValidationError("buildingId is required");
  requireBuildingAccess(event, buildingId);

  switch (field) {
    case "listServiceSchedules":
      return listServiceSchedules(event, buildingId);
    case "saveServiceSchedule":
      return saveServiceSchedule(args.input as SaveServiceScheduleInput);
    case "deleteServiceSchedule":
      return deleteItem(buildingId, SK.serviceSchedule(args.scheduleId), "ServiceSchedule", args.scheduleId);

    case "listShifts":
      return listShifts(event, buildingId);
    case "getOnDuty":
      return getOnDuty(event, buildingId);
    case "saveShift":
      return saveShift(args.input as SaveShiftInput);
    case "deleteShift":
      return deleteItem(buildingId, SK.shift(args.shiftId), "Shift", args.shiftId);

    case "listMaintenance":
      return listMaintenance(event, buildingId, args.status as MaintenanceStatus | undefined);
    case "saveMaintenance":
      return saveMaintenance(args.input as SaveMaintenanceInput);
    case "setMaintenanceStatus":
      return setMaintenanceStatus(buildingId, args.maintenanceId, args.status);
    case "deleteMaintenance":
      return deleteItem(buildingId, SK.maintenance(args.maintenanceId), "Maintenance", args.maintenanceId);

    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// SERVICE SCHEDULES
// ═══════════════════════════════════════════════════════════════════════════

async function listServiceSchedules(event: AppSyncResolverEvent<Args>, buildingId: string) {
  let items = await queryPrefix<ServiceScheduleItem>(buildingId, SK.serviceSchedulePrefix);
  if (!isStaff(event)) items = items.filter((s) => s.visibleToResidents);
  return { items: items.sort(byTime).map(scheduleOut), nextToken: null };
}

async function saveServiceSchedule(input: SaveServiceScheduleInput) {
  if (!input.title?.trim()) throw new ValidationError("title is required");
  const category = checkEnum(input.category, ServiceCategory, "category");
  const days = checkDays(input.days ?? []);
  checkTime(input.startTime, "startTime");
  checkTime(input.endTime, "endTime", false);
  if (input.endTime && toMin(input.endTime) <= toMin(input.startTime))
    throw new ValidationError("endTime must be after startTime");

  const existing = input.id
    ? await getItem<ServiceScheduleItem>(input.buildingId, SK.serviceSchedule(input.id), "ServiceSchedule", input.id)
    : undefined;
  const id = existing?.id ?? generateId();
  const ts = now();
  const item: ServiceScheduleItem = {
    PK: PK.building(input.buildingId),
    SK: SK.serviceSchedule(id),
    entityType: "SERVICE_SCHEDULE",
    id,
    buildingId: input.buildingId,
    title: input.title.trim(),
    category,
    days,
    startTime: input.startTime,
    endTime: input.endTime || undefined,
    notes: input.notes?.trim() || undefined,
    visibleToResidents: input.visibleToResidents ?? true,
    createdAt: existing?.createdAt ?? ts,
    updatedAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return scheduleOut(item);
}

// ═══════════════════════════════════════════════════════════════════════════
// SHIFTS
// ═══════════════════════════════════════════════════════════════════════════

async function listShifts(event: AppSyncResolverEvent<Args>, buildingId: string) {
  let items = await queryPrefix<ShiftItem>(buildingId, SK.shiftPrefix);
  if (!isStaff(event)) items = items.filter((s) => s.visibleToResidents);
  return { items: items.sort(byTime).map(shiftOut), nextToken: null };
}

async function getOnDuty(event: AppSyncResolverEvent<Args>, buildingId: string) {
  const { day, minutes } = nowLocal();
  let items = await queryPrefix<ShiftItem>(buildingId, SK.shiftPrefix);
  if (!isStaff(event)) items = items.filter((s) => s.visibleToResidents);
  return items.filter((s) => isOnDuty(s, day, minutes)).sort(byTime).map(shiftOut);
}

async function saveShift(input: SaveShiftInput) {
  if (!input.personName?.trim()) throw new ValidationError("personName is required");
  const role = checkEnum(input.role, StaffRole, "role");
  const days = checkDays(input.days ?? []);
  checkTime(input.startTime, "startTime");
  checkTime(input.endTime, "endTime");

  const existing = input.id
    ? await getItem<ShiftItem>(input.buildingId, SK.shift(input.id), "Shift", input.id)
    : undefined;
  const id = existing?.id ?? generateId();
  const ts = now();
  const item: ShiftItem = {
    PK: PK.building(input.buildingId),
    SK: SK.shift(id),
    entityType: "SHIFT",
    id,
    buildingId: input.buildingId,
    personName: input.personName.trim(),
    role,
    phone: input.phone?.trim() || undefined,
    guardId: input.guardId || undefined,
    days,
    startTime: input.startTime,
    endTime: input.endTime,
    notes: input.notes?.trim() || undefined,
    visibleToResidents: input.visibleToResidents ?? true,
    createdAt: existing?.createdAt ?? ts,
    updatedAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return shiftOut(item);
}

// ═══════════════════════════════════════════════════════════════════════════
// MAINTENANCE
// ═══════════════════════════════════════════════════════════════════════════

async function listMaintenance(
  event: AppSyncResolverEvent<Args>,
  buildingId: string,
  status?: MaintenanceStatus,
) {
  let items = await queryPrefix<MaintenanceItem>(buildingId, SK.maintenancePrefix);
  const admin = isAdmin(event);
  if (!isStaff(event)) {
    // Residents see upcoming / in-progress jobs announced to them.
    items = items.filter(
      (m) =>
        m.visibleToResidents &&
        (m.status === MaintenanceStatus.PENDING || m.status === MaintenanceStatus.IN_PROGRESS),
    );
  }
  if (status) items = items.filter((m) => m.status === status);
  items.sort(
    (a, b) =>
      a.scheduledDate.localeCompare(b.scheduledDate) ||
      (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? ""),
  );
  return { items: items.map((m) => maintenanceOut(m, admin)), nextToken: null };
}

async function saveMaintenance(input: SaveMaintenanceInput) {
  if (!input.title?.trim()) throw new ValidationError("title is required");
  if (!YMD.test(input.scheduledDate ?? "")) throw new ValidationError("scheduledDate must be YYYY-MM-DD");
  checkTime(input.scheduledTime, "scheduledTime", false);
  const priority = checkEnum(input.priority ?? MaintenancePriority.MEDIUM, MaintenancePriority, "priority");
  if (input.cost != null && !(input.cost >= 0)) throw new ValidationError("cost must be >= 0");

  const existing = input.id
    ? await getItem<MaintenanceItem>(input.buildingId, SK.maintenance(input.id), "Maintenance", input.id)
    : undefined;
  const id = existing?.id ?? generateId();
  const ts = now();
  const item: MaintenanceItem = {
    PK: PK.building(input.buildingId),
    SK: SK.maintenance(id),
    entityType: "MAINTENANCE",
    id,
    buildingId: input.buildingId,
    title: input.title.trim(),
    description: input.description?.trim() || undefined,
    area: input.area?.trim() || undefined,
    priority,
    status: existing?.status ?? MaintenanceStatus.PENDING,
    scheduledDate: input.scheduledDate,
    scheduledTime: input.scheduledTime || undefined,
    assignedTo: input.assignedTo?.trim() || undefined,
    cost: input.cost ?? undefined,
    visibleToResidents: input.visibleToResidents ?? false,
    completedAt: existing?.completedAt,
    createdAt: existing?.createdAt ?? ts,
    updatedAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return maintenanceOut(item, true);
}

async function setMaintenanceStatus(buildingId: string, maintenanceId: string, status: string) {
  const s = checkEnum(status, MaintenanceStatus, "status");
  const ts = now();
  const done = s === MaintenanceStatus.DONE;
  try {
    const r = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.maintenance(maintenanceId) },
        UpdateExpression: done
          ? "SET #s = :s, updatedAt = :u, completedAt = :u"
          : "SET #s = :s, updatedAt = :u REMOVE completedAt",
        ConditionExpression: "attribute_exists(SK)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": s, ":u": ts },
        ReturnValues: "ALL_NEW",
      }),
    );
    return maintenanceOut(r.Attributes as MaintenanceItem, true);
  } catch (e) {
    if ((e as { name?: string }).name === "ConditionalCheckFailedException")
      throw new NotFoundError("Maintenance", maintenanceId);
    throw e;
  }
}
