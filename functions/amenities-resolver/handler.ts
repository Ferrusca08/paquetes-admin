/**
 * UrbantIA — amenities-resolver Lambda Handler
 *
 * Multi-resolver for amenity management and reservations.
 *
 * Admin-only:   createAmenity, updateAmenity, setAmenityStatus, deleteAmenity, listReservations
 * Resident:     listAmenities, getAmenityAvailability, createReservation, listMyReservations
 * Resident/Admin: cancelReservation
 *
 * Each amenity has a booking mode, chosen by the administrator:
 *   BLOCKS   — fixed turns of slotMinutes (default, and what older amenities have)
 *   FREE     — the resident picks start and end, in steps of FREE_STEP minutes
 *   FULL_DAY — one booking takes the whole day
 *
 * A booking is exclusive (capacity 1) unless the administrator marks the amenity
 * as shared — classes and the like — and says how many fit at once.
 *
 * Concurrency: createReservation/cancelReservation use a TransactWriteItems with
 * atomic counters (SLOT#...) so nothing can be over-booked beyond the capacity
 * (capacity=1 ⇒ exclusive): one counter per block, one per step in FREE, one for
 * the day in FULL_DAY. The bookings already made that day are checked too, so
 * changing the mode never lets a new booking land on top of an old one.
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  DeleteCommand,
  ScanCommand,
  UpdateCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK, GSI1, GSI2, GSI_NAMES } from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  AmenityItem,
  ReservationItem,
  ResidentItem,
  CreateAmenityInput,
  UpdateAmenityInput,
  CreateReservationInput,
  BookingMode,
  PaymentAttempt,
} from "../shared/types.js";
import { AmenityStatus } from "../shared/types.js";
import { NotFoundError, ValidationError, ConflictError } from "../shared/errors.js";
import { generateId, now } from "../shared/utils.js";
import { authorize, inModule, caller, canStaff, requireStaffOf, type Policy } from "../shared/authz.js";

import { withErrorLog } from "../shared/errlog.js";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { checkPayFields, checkReceipt, deadline, isExpired, newPayment, payFields, paymentOut, receiptUploadUrl, RETRY_MS, REVIEW_MS, reviewOverdue } from "./payments.js";
const TZ = "America/Mexico_City";

// Who may call each field (deny by default — see shared/authz.ts).
const POLICY: Policy = inModule("AMENITIES", {
  listAmenities: "member",
  getAmenityAvailability: "member",
  createReservation: "member", // residents: themselves; staff: for a resident
  cancelReservation: "member", // residents: only their own (checked below)
  listMyReservations: "authenticated", // residents: own; staff: filtered to their buildings
  listReservations: "staff",
  createAmenity: "admin",
  updateAmenity: "admin",
  setAmenityStatus: "admin",
  deleteAmenity: "admin",
  // Payment of a booking (payments.ts): the resident sends the photo, the administration reviews it.
  getReservationReceiptUploadUrl: "resident",
  sendReservationReceipt: "resident",
  myReservationPayments: "resident",
  reviewReservationPayment: "admin",
});
const sns = new SNSClient({});

function callerGroups(event: AppSyncResolverEvent): string[] {
  const id = (event.identity || {}) as { groups?: string[]; claims?: Record<string, unknown> };
  if (Array.isArray(id.groups)) return id.groups;
  const c = id.claims?.["cognito:groups"];
  if (Array.isArray(c)) return c as string[];
  if (typeof c === "string") return c.split(",");
  return [];
}
function claim(event: AppSyncResolverEvent, key: string): string | undefined {
  return (event.identity?.claims || {})[key];
}
function isStaff(event: AppSyncResolverEvent): boolean {
  const g = callerGroups(event);
  return g.includes("admins") || g.includes("guardias");
}
/** Guard of that building or one of its admins (membership). */
async function requireStaffFor(event: AppSyncResolverEvent, buildingId: string): Promise<void> {
  await requireStaffOf(event, buildingId);
}
/**
 * Who the reservation is for. Residents: always themselves (from the ID token,
 * never a client-sent id). Staff: the resident they book for — e.g. a resident
 * without the app who called the office.
 */
async function reservationOwner(event: AppSyncResolverEvent, input: { buildingId: string; residentId?: string }) {
  if (isStaff(event)) {
    if (!input.buildingId || !input.residentId) throw new ValidationError("buildingId and residentId are required");
    await requireStaffFor(event, input.buildingId);
    return { buildingId: input.buildingId, residentId: input.residentId, byStaff: true };
  }
  const residentId = claim(event, "custom:residentId");
  const buildingId = claim(event, "custom:buildingId");
  if (!residentId || !buildingId) throw new Error("Unauthorized: requires a resident account linked to a unit");
  return { buildingId, residentId, byStaff: false };
}

// ─── time helpers ──────────────────────────────────────────────────────────
const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Current wall-clock date/time in the building timezone. */
function nowLocal(): { date: string; time: string } {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
}
/** Day of week (0=Sunday) for a YYYY-MM-DD in the building timezone. */
function weekday(date: string): number {
  // Anchor at noon UTC to avoid tz date rollover, then read weekday in TZ.
  const d = new Date(`${date}T12:00:00Z`);
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

// ─── booking modes ─────────────────────────────────────────────────────────
/** Steps of a FREE booking, in minutes; also its shortest length. */
const FREE_STEP = 30;
const MODES: BookingMode[] = ["BLOCKS", "FREE", "FULL_DAY"];
/** Counter of a FULL_DAY booking (blocks and steps use their HH:MM). */
const DAY_CELL = "DAY";
const modeOf = (a: Pick<AmenityItem, "bookingMode">): BookingMode => a.bookingMode ?? "BLOCKS";
/** A whole day is for one booking, whatever the capacity says. */
const capacityOf = (a: AmenityItem) => (modeOf(a) === "FULL_DAY" ? 1 : a.capacity);

/** [start, end) minutes of everything that can be picked: blocks, steps or the day. */
function intervals(a: AmenityItem): [number, number][] {
  const open = toMin(a.openTime), close = toMin(a.closeTime);
  if (modeOf(a) === "FULL_DAY") return [[open, close]];
  const out: [number, number][] = [];
  if (modeOf(a) === "FREE") for (let s = open; s < close; s += FREE_STEP) out.push([s, Math.min(s + FREE_STEP, close)]);
  else for (let s = open; s + a.slotMinutes <= close; s += a.slotMinutes) out.push([s, s + a.slotMinutes]);
  return out;
}

/** Most bookings going on at once at some moment of [start, end). */
function peak(booked: ReservationItem[], start: number, end: number): number {
  const inside = booked.filter((r) => toMin(r.startTime) < end && toMin(r.endTime) > start);
  const moments = [start, ...inside.map((r) => toMin(r.startTime)).filter((m) => m > start)];
  return Math.max(0, ...moments.map((m) => inside.filter((r) => toMin(r.startTime) <= m && toMin(r.endTime) > m).length));
}

/** Too late to book: it already started (a whole day can still be taken until it closes). */
function isPast(a: AmenityItem, date: string, start: number, local = nowLocal()): boolean {
  if (date !== local.date) return date < local.date;
  return modeOf(a) === "FULL_DAY" ? a.closeTime <= local.time : start <= toMin(local.time);
}

/** Bookings of an amenity on one day, in any mode. */
async function bookedOn(buildingId: string, amenityId: string, date: string): Promise<ReservationItem[]> {
  const out: ReservationItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI2,
        KeyConditionExpression: "gsi2pk = :pk AND gsi2sk BETWEEN :from AND :to",
        ExpressionAttributeValues: { ":pk": `BLDG#${buildingId}#RESV`, ":from": `${date}#00:00`, ":to": `${date}#23:59` },
        ExclusiveStartKey: lastKey,
      }),
    );
    out.push(...((r.Items as ReservationItem[]) ?? []));
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  return settle(out.filter((x) => x.amenityId === amenityId));
}

function checkAmenity(a: Pick<AmenityItem, "name" | "capacity" | "slotMinutes" | "openTime" | "closeTime" | "bookingMode" | "days">) {
  if (!a.name) throw new ValidationError("Escribe el nombre.");
  if (a.bookingMode && !MODES.includes(a.bookingMode)) throw new ValidationError("La forma de reserva no es válida.");
  if (!HHMM.test(a.openTime) || !HHMM.test(a.closeTime)) throw new ValidationError("Revisa el horario (HH:MM).");
  if (toMin(a.closeTime) <= toMin(a.openTime)) throw new ValidationError("La hora de cierre debe ser después de la de apertura.");
  if (!a.days?.length) throw new ValidationError("Elige al menos un día.");
  if (modeOf(a) !== "FULL_DAY" && !(a.capacity >= 1)) throw new ValidationError("El cupo debe ser de al menos 1.");
  if (modeOf(a) !== "BLOCKS") return;
  if (!(a.slotMinutes >= 5)) throw new ValidationError("Cada turno debe durar al menos 5 minutos.");
  if (toMin(a.openTime) + a.slotMinutes > toMin(a.closeTime)) throw new ValidationError("El turno no cabe en el horario.");
}

// ─── mappers ─────────────────────────────────────────────────────────────
/** Bank details only for the administration: residents get them with their booking. */
function amenityOut(a: AmenityItem, admin = false) {
  return {
    requiresPayment: !!a.requiresPayment,
    price: a.requiresPayment || admin ? (a.price ?? null) : null,
    ...(admin ? { payBank: a.payBank ?? null, payAccount: a.payAccount ?? null, payHolder: a.payHolder ?? null, payConcept: a.payConcept ?? null, payPhone: a.payPhone ?? null } : {}),
    id: a.id,
    buildingId: a.buildingId,
    name: a.name,
    category: a.category ?? null,
    description: a.description ?? null,
    capacity: a.capacity,
    slotMinutes: a.slotMinutes,
    bookingMode: modeOf(a),
    openTime: a.openTime,
    closeTime: a.closeTime,
    days: a.days,
    status: a.status,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}
/** `full`: with the payment details and the receipt (its resident and the administration). */
async function reservationOut(r: ReservationItem, full = true) {
  return {
    payment: await paymentOut(r, full),
    id: r.id,
    buildingId: r.buildingId,
    amenityId: r.amenityId,
    amenityName: r.amenityName,
    residentId: r.residentId,
    residentName: r.residentName,
    towerName: r.towerName ?? null,
    unitNumber: r.unitNumber ?? null,
    date: r.date,
    startTime: r.startTime,
    endTime: r.endTime,
    guests: r.guests ?? null,
    fullDay: !!r.fullDay,
    createdAt: r.createdAt,
    createdByStaff: (r as any).createdByStaff ?? null,
  };
}

const run = async (event: AppSyncResolverEvent) => {
  const field = event.info.fieldName;
  await authorize(event, POLICY);

  switch (field) {
    case "listAmenities":
      return listAmenities(event as AppSyncResolverEvent<{ buildingId: string }>);
    case "getAmenityAvailability":
      return getAmenityAvailability(
        event as AppSyncResolverEvent<{ buildingId: string; amenityId: string; date: string }>,
      );
    case "listMyReservations":
      return listMyReservations(event as AppSyncResolverEvent<{ residentId: string }>);
    case "listReservations":
      return listReservations(
        event as AppSyncResolverEvent<{ buildingId: string; fromDate: string; toDate: string }>,
      );
    case "createAmenity":
      return createAmenity(event as AppSyncResolverEvent<{ input: CreateAmenityInput }>);
    case "updateAmenity":
      return updateAmenity(event as AppSyncResolverEvent<{ input: UpdateAmenityInput }>);
    case "setAmenityStatus":
      return setAmenityStatus(
        event as AppSyncResolverEvent<{ buildingId: string; amenityId: string; status: AmenityStatus }>,
      );
    case "deleteAmenity":
      return deleteAmenity(event as AppSyncResolverEvent<{ buildingId: string; amenityId: string }>);
    case "createReservation":
      return createReservation(event as AppSyncResolverEvent<{ input: CreateReservationInput }>);
    case "cancelReservation":
      return cancelReservation(
        event as AppSyncResolverEvent<{ buildingId: string; reservationId: string }>,
      );
    case "getReservationReceiptUploadUrl": {
      const args = event.arguments as { reservationId: string; fileExtension: string };
      return receiptUploadUrl(await toPay(event, args.reservationId), args.fileExtension);
    }
    case "sendReservationReceipt":
      return sendReservationReceipt(event as AppSyncResolverEvent<{ reservationId: string; uploadKey: string }>);
    case "myReservationPayments":
      return myReservationPayments(event);
    case "reviewReservationPayment":
      return reviewReservationPayment(event as AppSyncResolverEvent<{ input: ReviewInput }>);
    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// AMENITIES
// ═══════════════════════════════════════════════════════════════════════════

async function getAmenity(buildingId: string, amenityId: string): Promise<AmenityItem> {
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.amenity(amenityId) } }),
  );
  if (!r.Item) throw new NotFoundError("Amenity", amenityId);
  return r.Item as AmenityItem;
}

async function listAmenities(event: AppSyncResolverEvent<{ buildingId: string }>) {
  const { buildingId } = event.arguments;
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "AMEN#" },
    }),
  );
  const c = caller(event);
  const admin = c.isAdmin || c.isSuperAdmin;
  return { items: (r.Items as AmenityItem[]).map((a) => amenityOut(a, admin)), nextToken: null };
}

async function createAmenity(event: AppSyncResolverEvent<{ input: CreateAmenityInput }>) {
  const { input } = event.arguments;
  checkAmenity({ ...input, name: input.name?.trim() });
  const pay = payFields(input);
  checkPayFields(pay);

  const id = generateId();
  const ts = now();
  const item: AmenityItem = {
    PK: PK.building(input.buildingId),
    SK: SK.amenity(id),
    entityType: "AMENITY",
    id,
    buildingId: input.buildingId,
    name: input.name.trim(),
    category: input.category,
    description: input.description,
    capacity: input.capacity,
    slotMinutes: input.slotMinutes,
    ...(input.bookingMode ? { bookingMode: input.bookingMode } : {}),
    openTime: input.openTime,
    closeTime: input.closeTime,
    days: input.days,
    ...pay,
    status: AmenityStatus.ACTIVE,
    createdAt: ts,
    updatedAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return amenityOut(item, true);
}

async function updateAmenity(event: AppSyncResolverEvent<{ input: UpdateAmenityInput }>) {
  const { input } = event.arguments;
  const existing = await getAmenity(input.buildingId, input.id);
  const merged: AmenityItem = {
    ...existing,
    name: input.name?.trim() ?? existing.name,
    category: input.category ?? existing.category,
    description: input.description ?? existing.description,
    capacity: input.capacity ?? existing.capacity,
    slotMinutes: input.slotMinutes ?? existing.slotMinutes,
    ...(input.bookingMode ?? existing.bookingMode ? { bookingMode: input.bookingMode ?? existing.bookingMode } : {}),
    openTime: input.openTime ?? existing.openTime,
    closeTime: input.closeTime ?? existing.closeTime,
    days: input.days ?? existing.days,
    ...payFields(input, existing),
    updatedAt: now(),
  };
  checkAmenity(merged);
  checkPayFields(merged);
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: merged }));
  return amenityOut(merged, true);
}

async function setAmenityStatus(
  event: AppSyncResolverEvent<{ buildingId: string; amenityId: string; status: AmenityStatus }>,
) {
  const { buildingId, amenityId, status } = event.arguments;
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.amenity(amenityId) },
      UpdateExpression: "SET #s = :s, updatedAt = :u",
      ConditionExpression: "attribute_exists(SK)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":s": status, ":u": now() },
      ReturnValues: "ALL_NEW",
    }),
  );
  return amenityOut(r.Attributes as AmenityItem, true);
}

async function deleteAmenity(event: AppSyncResolverEvent<{ buildingId: string; amenityId: string }>) {
  const { buildingId, amenityId } = event.arguments;
  await docClient.send(
    new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.amenity(amenityId) } }),
  );
  return amenityId;
}

// ═══════════════════════════════════════════════════════════════════════════
// AVAILABILITY
// ═══════════════════════════════════════════════════════════════════════════

async function getAmenityAvailability(
  event: AppSyncResolverEvent<{ buildingId: string; amenityId: string; date: string }>,
) {
  const { buildingId, amenityId, date } = event.arguments;
  const amenity = await getAmenity(buildingId, amenityId);
  if (amenity.status !== AmenityStatus.ACTIVE) return [];
  if (!amenity.days.includes(weekday(date))) return []; // day not offered

  // Booked counts for this amenity+date, and the bookings themselves
  // (bookings first: reading them frees the ones nobody paid)
  const booked = await bookedOn(buildingId, amenityId, date);
  const counts = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.slotPrefix(amenityId, date) },
    }),
  );
  const byStart: Record<string, number> = {};
  for (const it of counts.Items || []) {
    const start = (it.SK as string).split("#").pop()!; // SLOT#amen#date#HH:MM
    byStart[start] = (it.count as number) ?? 0;
  }

  const local = nowLocal();
  const capacity = capacityOf(amenity);
  const slots = [];
  for (const [start, end] of intervals(amenity)) {
    if (isPast(amenity, date, start, local)) continue;
    const cell = modeOf(amenity) === "FULL_DAY" ? DAY_CELL : toHHMM(start);
    const reserved = Math.max(byStart[cell] ?? 0, peak(booked, start, end));
    slots.push({
      startTime: toHHMM(start),
      endTime: toHHMM(end),
      capacity,
      reserved,
      available: Math.max(0, capacity - reserved),
    });
  }
  return slots;
}

// ═══════════════════════════════════════════════════════════════════════════
// RESERVATIONS
// ═══════════════════════════════════════════════════════════════════════════

const taken = (a: AmenityItem) => (capacityOf(a) > 1 ? "Ese horario ya está lleno. Elige otro." : modeOf(a) === "FULL_DAY" ? "Ese día ya está reservado. Elige otro." : "Ese horario ya está reservado. Elige otro.");

/** Hours a booking takes and the counters it uses, by the amenity's mode. */
function bookingOf(amenity: AmenityItem, input: CreateReservationInput): { startTime: string; endTime: string; cells: string[] } {
  if (modeOf(amenity) === "FULL_DAY") return { startTime: amenity.openTime, endTime: amenity.closeTime, cells: [DAY_CELL] };
  const bad = new ValidationError("Horario inválido para esta amenidad");
  if (!HHMM.test(input.startTime ?? "") || (input.endTime && !HHMM.test(input.endTime))) throw bad;
  const all = intervals(amenity);
  const first = all.findIndex(([s]) => s === toMin(input.startTime));
  if (first < 0) throw bad;
  // Without an end: one block (or one step, for apps that don't know about FREE).
  const last = modeOf(amenity) === "FREE" && input.endTime ? all.findIndex(([, e]) => e === toMin(input.endTime!)) : first;
  if (last < first) throw bad;
  return { startTime: input.startTime, endTime: toHHMM(all[last][1]), cells: all.slice(first, last + 1).map(([s]) => toHHMM(s)) };
}

async function createReservation(event: AppSyncResolverEvent<{ input: CreateReservationInput }>) {
  const { input } = event.arguments;
  const { buildingId, residentId, byStaff } = await reservationOwner(event, input);

  const amenity = await getAmenity(buildingId, input.amenityId);
  if (amenity.status !== AmenityStatus.ACTIVE)
    throw new ValidationError("La amenidad está fuera de servicio");
  if (!amenity.days.includes(weekday(input.date)))
    throw new ValidationError("La amenidad no está disponible ese día");

  const { startTime, endTime, cells } = bookingOf(amenity, input);
  if (isPast(amenity, input.date, toMin(startTime))) throw new ValidationError("No se puede reservar en el pasado");
  const booked = await bookedOn(buildingId, amenity.id, input.date);
  // Not even where there is room for several (classes): nobody books twice at once.
  if (peak(booked.filter((r) => r.residentId === residentId), toMin(startTime), toMin(endTime)) > 0) {
    throw new ConflictError("Ya tienes una reserva en ese horario");
  }
  if (peak(booked, toMin(startTime), toMin(endTime)) >= capacityOf(amenity)) throw new ConflictError(taken(amenity));

  // Resident profile (name / location)
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  const resident = res.Item as ResidentItem | undefined;
  if (!resident) throw new NotFoundError("Resident", residentId);

  const payment = newPayment(amenity, resident, { date: input.date, startTime });
  const id = generateId();
  const gsi1 = GSI1.reservationByResident(residentId, input.date, startTime);
  const gsi2 = GSI2.reservationByBuilding(buildingId, input.date, startTime);
  const item: ReservationItem = {
    PK: PK.building(buildingId),
    SK: SK.reservation(id),
    ...gsi1,
    ...gsi2,
    entityType: "RESERVATION",
    id,
    buildingId,
    amenityId: amenity.id,
    amenityName: amenity.name,
    residentId,
    residentName: resident?.fullName ?? "Residente",
    towerName: resident?.towerName,
    unitNumber: resident?.unitNumber,
    date: input.date,
    startTime,
    endTime,
    cells,
    ...(modeOf(amenity) === "FULL_DAY" ? { fullDay: true } : {}),
    guests: input.guests,
    ...(payment ? { payment } : {}),
    createdAt: now(),
    ...(byStaff ? { createdByStaff: String((event.identity?.claims as any)?.name || (event.identity?.claims as any)?.email || "staff").slice(0, 80) } : {}),
  };

  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          ...cells.map((cell) => ({
            Update: {
              TableName: TABLE_NAME,
              Key: { PK: PK.building(buildingId), SK: SK.slot(amenity.id, input.date, cell) },
              UpdateExpression: "SET #c = if_not_exists(#c, :zero) + :one, entityType = :et",
              ConditionExpression: "attribute_not_exists(#c) OR #c < :cap",
              ExpressionAttributeNames: { "#c": "count" },
              ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":cap": capacityOf(amenity), ":et": "SLOT" },
            },
          })),
          {
            Put: {
              TableName: TABLE_NAME,
              Item: item,
              ConditionExpression: "attribute_not_exists(SK)",
            },
          },
        ],
      }),
    );
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === "TransactionCanceledException") {
      throw new ConflictError(taken(amenity));
    }
    throw err;
  }

  return reservationOut(item);
}

/**
 * Deletes a booking and gives its room back. If a receipt was ever sent, a copy
 * stays as payment history: the resident can still read why it was rejected.
 */
async function removeReservation(resv: ReservationItem, closed: "EXPIRED" | "CANCELLED") {
  const onlyIfExpired = closed === "EXPIRED";
  const { gsi2pk: _g1, gsi2sk: _g2, ...keep } = resv;
  const history = resv.payment && (resv.payment.attempts?.length || resv.payment.s3Key)
    ? [
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...keep,
              SK: `${HISTORY}${resv.id}`,
              gsi1sk: `${HISTORY}${resv.date}#${resv.startTime}`,
              entityType: "RESERVATION_PAYMENT",
              payment: { ...resv.payment, closed },
              ttl: Math.floor(Date.now() / 1000) + 365 * 86400,
            },
          },
        },
      ]
    : [];
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        ...history,
        // Bookings from before the modes have no cells: theirs is the start time.
        ...(resv.cells ?? [resv.startTime]).map((cell) => ({
          Update: {
            TableName: TABLE_NAME,
            Key: { PK: PK.building(resv.buildingId), SK: SK.slot(resv.amenityId, resv.date, cell) },
            UpdateExpression: "SET #c = #c - :one",
            ConditionExpression: "attribute_exists(#c) AND #c > :zero",
            ExpressionAttributeNames: { "#c": "count" },
            ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
          },
        })),
        {
          Delete: {
            TableName: TABLE_NAME,
            Key: { PK: PK.building(resv.buildingId), SK: SK.reservation(resv.id) },
            ...(onlyIfExpired
              ? {
                  // They may be paying right now: only drop it while it is still unpaid.
                  ConditionExpression: "payment.#st = :pending AND payment.payBy <= :now",
                  ExpressionAttributeNames: { "#st": "status" },
                  ExpressionAttributeValues: { ":pending": "PENDING", ":now": now() },
                }
              : {}),
          },
        },
      ],
    }),
  );
}

/**
 * Applies the deadlines that already passed: frees what nobody paid and approves
 * the receipts nobody reviewed. Returns the bookings that stand. It runs whenever
 * bookings are read, and every half hour for everybody (sweep).
 */
async function settle(items: ReservationItem[]): Promise<ReservationItem[]> {
  const out = await Promise.all(
    items.map(async (r) => {
      if (!isExpired(r) && !reviewOverdue(r)) return r;
      try {
        if (isExpired(r)) {
          await removeReservation(r, "EXPIRED");
          await notifyPayment(r, "EXPIRED");
          return null;
        }
        const paid = await decide(r, ["IN_REVIEW"], { result: "APPROVED", auto: true });
        await notifyPayment(paid, "APPROVED");
        return paid;
      } catch (err) {
        // Somebody else just did it, or the receipt arrived in time.
        if (!["TransactionCanceledException", "ConditionalCheckFailedException"].includes((err as { name?: string }).name ?? "")) throw err;
        return r;
      }
    }),
  );
  return out.filter((r): r is ReservationItem => !!r);
}

/** Every half hour (EventBridge): so the notice arrives even if nobody opens the app. */
async function sweep() {
  let lastKey: Record<string, unknown> | undefined;
  let seen = 0, left = 0;
  do {
    const r = await docClient.send(
      new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression: "entityType = :et AND payment.#st IN (:p, :r)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":et": "RESERVATION", ":p": "PENDING", ":r": "IN_REVIEW" },
        ExclusiveStartKey: lastKey,
      }),
    );
    const items = (r.Items as ReservationItem[]) ?? [];
    seen += items.length;
    left += (await settle(items)).length;
    lastKey = r.LastEvaluatedKey;
  } while (lastKey);
  console.log(`[amenities] ${seen} payments open · ${seen - left} released`);
}

// ─── payment of a booking ────────────────────────────────────────────────
const HISTORY = "RPAY#";
const EXPIRED = "Se terminó el tiempo para pagar y el espacio se liberó. Puedes reservar de nuevo.";

async function findReservation(buildingId: string, id: string): Promise<ReservationItem> {
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.reservation(id) } }),
  );
  if (!r.Item) throw new ValidationError(EXPIRED);
  return r.Item as ReservationItem;
}

/** The caller's own booking, still waiting for its payment. */
async function toPay(event: AppSyncResolverEvent, id: string): Promise<ReservationItem> {
  const c = caller(event);
  const r = await findReservation(c.buildingId!, id);
  if (r.residentId !== c.residentId) throw new ValidationError("Esa reserva no es tuya.");
  if (!r.payment) throw new ValidationError("Esta reserva no requiere pago.");
  if (r.payment.status !== "PENDING") throw new ValidationError(r.payment.status === "PAID" ? "Esta reserva ya está pagada." : "Tu comprobante ya está en revisión.");
  if (isExpired(r)) throw new ValidationError(EXPIRED);
  return r;
}

async function setPayment(r: ReservationItem, from: string[], set: Record<string, unknown>, remove: string[], extra = "", values: Record<string, unknown> = {}) {
  const names: Record<string, string> = { "#st": "status" };
  const vals: Record<string, unknown> = { ...values };
  const sets = Object.entries(set).map(([k, v]) => { names[`#${k}`] = k; vals[`:${k}`] = v; return `payment.#${k} = :${k}`; });
  const removes = remove.map((k) => { names[`#${k}`] = k; return `payment.#${k}`; });
  from.forEach((f, i) => { vals[`:from${i}`] = f; });
  const res = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: r.PK, SK: r.SK },
      UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`,
      ConditionExpression: `payment.#st IN (${from.map((_, i) => `:from${i}`).join(", ")})${extra}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: vals,
      ReturnValues: "ALL_NEW",
    }),
  );
  return res.Attributes as ReservationItem;
}

async function sendReservationReceipt(event: AppSyncResolverEvent<{ reservationId: string; uploadKey: string }>) {
  const { reservationId, uploadKey } = event.arguments;
  const r = await toPay(event, reservationId);
  await checkReceipt(r, uploadKey);
  try {
    return await reservationOut(
      await setPayment(r, ["PENDING"], { status: "IN_REVIEW", s3Key: uploadKey, sentAt: now(), reviewBy: deadline(r, Date.now(), REVIEW_MS) }, ["note"], " AND payment.payBy > :now", { ":now": now() }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") throw new ValidationError(EXPIRED);
    throw err;
  }
}

type ReviewInput = { buildingId: string; reservationId: string; approve: boolean; reason?: string | null; detail?: string | null };

/** Writes the decision and adds it to the booking's payment history. */
async function decide(r: ReservationItem, from: string[], d: Pick<PaymentAttempt, "result" | "reason" | "detail" | "auto">, by?: string) {
  const p = r.payment!, reviewedAt = now();
  const attempt = Object.fromEntries(
    Object.entries({ ...d, s3Key: p.s3Key, sentAt: p.sentAt, reviewedAt }).filter(([, v]) => v !== undefined),
  );
  const attempts = [...(p.attempts ?? []), attempt];
  const who = { reviewedAt, reviewedBy: by ?? "auto" };
  return d.result === "APPROVED"
    ? setPayment(r, from, { status: "PAID", attempts, ...who }, ["note", "reviewBy"])
    : setPayment(r, from, { status: "PENDING", note: d.reason, payBy: deadline(r, Date.now(), RETRY_MS), attempts, ...who }, ["s3Key", "sentAt", "reviewBy"]);
}

async function notifyPayment(r: ReservationItem, result: "APPROVED" | "REJECTED" | "EXPIRED") {
  if (!process.env.NOTIFICATION_TOPIC_ARN) return;
  await sns
    .send(
      new PublishCommand({
        TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
        Subject: "UrbantIA:RESERVATION_PAYMENT",
        Message: JSON.stringify({
          type: "RESERVATION_PAYMENT", result, buildingId: r.buildingId, residentId: r.residentId, reservationId: r.id, amenityName: r.amenityName,
          date: r.date, startTime: r.startTime, endTime: r.endTime, fullDay: !!r.fullDay, reason: r.payment!.note, payBy: r.payment!.payBy,
        }),
      }),
    )
    .catch((err) => console.error("[amenities] RESERVATION_PAYMENT publish failed:", err));
}

/** Approve (also without a receipt: paid at the office) or reject with a reason and its explanation. */
async function reviewReservationPayment(event: AppSyncResolverEvent<{ input: ReviewInput }>) {
  const { buildingId, reservationId, approve, ...why } = event.arguments.input;
  const reason = why.reason?.replace(/\s+/g, " ").trim(), detail = why.detail?.trim();
  if (!approve) {
    if (!reason || reason.length > 80) throw new ValidationError("Elige el motivo del rechazo.");
    if (!detail || detail.length < 10) throw new ValidationError("Explica con más detalle por qué lo rechazas.");
    if (detail.length > 500) throw new ValidationError("La explicación es demasiado larga.");
  }
  const r = await findReservation(buildingId, reservationId);
  if (!r.payment) throw new ValidationError("Esta reserva no requiere pago.");
  let out: ReservationItem;
  try {
    out = approve
      ? await decide(r, ["PENDING", "IN_REVIEW"], { result: "APPROVED" }, caller(event).sub)
      : await decide(r, ["IN_REVIEW"], { result: "REJECTED", reason, detail }, caller(event).sub);
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") throw new ConflictError("Este pago ya se había revisado.");
    throw err;
  }
  await notifyPayment(out, approve ? "APPROVED" : "REJECTED");
  return reservationOut(out);
}

/** The resident's payments of amenities, newest first: current, past, and of bookings already gone. */
async function myReservationPayments(event: AppSyncResolverEvent) {
  const residentId = caller(event).residentId!;
  const [current, gone] = await Promise.all(
    ["RESV#", HISTORY].map((sk) =>
      docClient
        .send(
          new QueryCommand({
            TableName: TABLE_NAME,
            IndexName: GSI_NAMES.GSI1,
            KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
            ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": sk },
            ScanIndexForward: false,
          }),
        )
        .then((r) => (r.Items as ReservationItem[]) ?? []),
    ),
  );
  const items = [...(await settle(current.filter((r) => r.payment))), ...gone].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return Promise.all(items.slice(0, 50).map((r) => reservationOut(r)));
}

async function cancelReservation(
  event: AppSyncResolverEvent<{ buildingId: string; reservationId: string }>,
) {
  const { buildingId, reservationId } = event.arguments;
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.reservation(reservationId) } }),
  );
  const resv = r.Item as ReservationItem | undefined;
  if (!resv) throw new NotFoundError("Reservation", reservationId);

  // Staff may cancel any reservation of their building (phone requests);
  // residents only their own (identity from the ID token).
  if (isStaff(event)) await requireStaffFor(event, buildingId);
  else if (claim(event, "custom:residentId") !== resv.residentId) {
    throw new Error("Unauthorized: cannot cancel another resident's reservation");
  }

  await removeReservation(resv, "CANCELLED");
  return reservationId;
}

async function listMyReservations(
  event: AppSyncResolverEvent<{ residentId: string; includePast?: boolean }>,
) {
  const { includePast } = event.arguments;
  // Residents read only their own reservations; staff may read anyone's.
  const residentId = isStaff(event) ? event.arguments.residentId : claim(event, "custom:residentId");
  if (!residentId) throw new Error("Unauthorized: requires a resident account linked to a unit");
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": "RESV#" },
    }),
  );
  const today = nowLocal().date;
  let items = r.Items as ReservationItem[];
  // Staff only see bookings of buildings they work in.
  if (isStaff(event)) {
    const c = caller(event);
    const allowed = await Promise.all(items.map((x) => canStaff(c, x.buildingId)));
    items = items.filter((_, i) => allowed[i]);
  }
  items = await settle(items);
  if (!includePast) items = items.filter((x) => x.date >= today); // upcoming only
  const key = (x: ReservationItem) => `${x.date}${x.startTime}`;
  items.sort((a, b) =>
    includePast ? key(b).localeCompare(key(a)) /* newest first */ : key(a).localeCompare(key(b)),
  );
  const c = caller(event);
  const full = !c.isGuard;
  return { items: await Promise.all(items.map((x) => reservationOut(x, full))), nextToken: null };
}

async function listReservations(
  event: AppSyncResolverEvent<{ buildingId: string; fromDate: string; toDate: string }>,
) {
  const { buildingId, fromDate, toDate } = event.arguments;
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI2,
      KeyConditionExpression: "gsi2pk = :pk AND gsi2sk BETWEEN :from AND :to",
      ExpressionAttributeValues: {
        ":pk": `BLDG#${buildingId}#RESV`,
        ":from": `${fromDate}#00:00`,
        ":to": `${toDate}#23:59`,
      },
    }),
  );
  const c = caller(event);
  const items = await settle(r.Items as ReservationItem[]);
  return { items: await Promise.all(items.map((x) => reservationOut(x, c.isAdmin || c.isSuperAdmin))), nextToken: null };
}

const resolve = withErrorLog("amenities", run, { createReservation: "reservations" });
/** EventBridge names itself in `detail-type`; an AppSync event has no such field. */
export const handler = async (event: any) => (event?.["detail-type"] === "Scheduled Event" && event.source === "aws.events" ? sweep() : resolve(event));
