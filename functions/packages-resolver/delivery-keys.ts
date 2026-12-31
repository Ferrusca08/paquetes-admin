/**
 * "Clave del repartidor": the one-time key some carriers (Amazon, Mercado
 * Libre…) ask for before handing a package over. The resident has it and the
 * guard is the one at the door, so it travels through the app:
 *
 *   ahead    the resident saves it in the morning; the guard finds it ready
 *   on time  the guard asks, the resident gets a push and types it
 *
 * It is not the pickup code: that one proves who takes a package OUT of the
 * booth. Rules this file keeps:
 *   - a guard only sees a key by asking for that apartment and carrier, and
 *     every guard who sees it is written down;
 *   - the key is erased when used and never outlives the day;
 *   - it never goes in a push (visible on a locked phone) nor in a log.
 *
 *   PK BLDG#<buildingId> / SK DKEY#<unitId>#<id>
 */
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { randomUUID } from "node:crypto";
import { docClient } from "../shared/dynamo-client.js";
import { PK, SK, TABLE_NAME } from "../shared/constants.js";
import { ValidationError } from "../shared/errors.js";
import { actorName, normalizeName } from "../shared/utils.js";
import { listBuildingResidents } from "../shared/accounts.js";
import { requireResidentCaller } from "../shared/authz.js";
import type { AppSyncResolverEvent, ResidentItem } from "../shared/types.js";

const sns = new SNSClient({});

/** WAITING: the guard asked · READY: there is a key · ON_MY_WAY / NO_KEY: the resident's other answers · USED */
export type DeliveryKeyStatus = "WAITING" | "READY" | "ON_MY_WAY" | "NO_KEY" | "USED";

export interface DeliveryKeyItem {
  PK: string;
  SK: string;
  entityType: "DELIVERY_KEY";
  id: string;
  buildingId: string;
  unitId: string;
  carrier: string;
  status: DeliveryKeyStatus;
  /** Erased when used. */
  secret?: string;
  /** Who sent it or answered. */
  residentName?: string;
  /** Guard who asked; missing when the resident sent it ahead. */
  requestedBy?: string;
  /** Guards who saw it. */
  seenBy?: string[];
  residentReachable?: boolean;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
  ttl: number;
}

const MIN = 60_000;
const REQUEST_MINUTES = 30;
const ANSWERED_MINUTES = 120;
const USED_DAYS = 30;
const MAX_ACTIVE = 5;

const epoch = (ms: number) => Math.floor(ms / 1000);
const sk = (unitId: string, id = "") => `DKEY#${unitId}#${id}`;
const isLive = (k: DeliveryKeyItem, now: number) => Date.parse(k.expiresAt) > now;
const sameCarrier = (a: string, b: string) => normalizeName(a) === normalizeName(b);

/** Midnight in Mexico City (at least two hours from now, for a late delivery). */
export function endOfDay(now: number): number {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date(now));
  return Math.max(Date.parse(`${day}T23:59:59-06:00`), now + 120 * MIN);
}

export function cleanCarrier(v: unknown): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!s) throw new ValidationError("Elige la paquetería.");
  return s;
}

/** Digits, letters or a word ("clave dinámica"), as carriers send them. */
export function cleanSecret(v: unknown): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} -]{2,29}$/u.test(s)) {
    throw new ValidationError("Revisa la clave: debe tener entre 3 y 30 letras o números.");
  }
  return s;
}

/** `reveal` is only for the unit's residents and for a guard whose look was recorded. */
function toGraphQL(k: DeliveryKeyItem, reveal: boolean) {
  return {
    id: k.id,
    buildingId: k.buildingId,
    unitId: k.unitId,
    carrier: k.carrier,
    status: k.status,
    key: reveal && k.status === "READY" ? k.secret ?? null : null,
    residentName: k.residentName ?? null,
    requestedBy: k.requestedBy ?? null,
    seenBy: k.seenBy ?? [],
    residentReachable: k.residentReachable ?? null,
    createdAt: k.createdAt,
    expiresAt: k.expiresAt,
    usedAt: k.usedAt ?? null,
  };
}

async function listUnitKeys(buildingId: string, unitId: string, now: number): Promise<DeliveryKeyItem[]> {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": sk(unitId) },
      ConsistentRead: true,
    }),
  );
  // DynamoDB may take hours to purge expired items: never serve one.
  return ((r.Items as DeliveryKeyItem[]) || []).filter((k) => isLive(k, now)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function getKey(buildingId: string, unitId: string, id: string, now: number): Promise<DeliveryKeyItem> {
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: sk(unitId, id) }, ConsistentRead: true }),
  );
  const k = r.Item as DeliveryKeyItem | undefined;
  if (!k || !isLive(k, now)) throw new ValidationError("Esta solicitud ya venció.");
  return k;
}

/** The caller's own apartment, always from their record and never from the arguments. */
async function myUnit(event: AppSyncResolverEvent<any>): Promise<ResidentItem> {
  const { buildingId, residentId } = requireResidentCaller(event);
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  const me = r.Item as ResidentItem | undefined;
  if (!me?.unitId) throw new ValidationError("Tu cuenta no está vinculada a un departamento.");
  return me;
}

// ─── Resident ────────────────────────────────────────────────────────────

export async function myDeliveryKeys(event: AppSyncResolverEvent<any>) {
  const me = await myUnit(event);
  return (await listUnitKeys(me.buildingId, me.unitId, Date.now())).map((k) => toGraphQL(k, true));
}

export async function saveDeliveryKey(event: AppSyncResolverEvent<{ carrier?: string; key: string; requestId?: string }>) {
  const me = await myUnit(event);
  const now = Date.now();
  const secret = cleanSecret(event.arguments.key);

  const { requestId } = event.arguments;
  if (requestId) {
    const req = await getKey(me.buildingId, me.unitId, requestId, now);
    if (req.status === "USED") throw new ValidationError("Este paquete ya se recibió.");
    return toGraphQL(await answer(req, { status: "READY", secret, residentName: me.fullName }, now + ANSWERED_MINUTES * MIN), true);
  }

  const carrier = cleanCarrier(event.arguments.carrier);
  const active = (await listUnitKeys(me.buildingId, me.unitId, now)).filter((k) => k.status !== "USED");
  // The guard is asking for this very one: answer instead of leaving a second record.
  const asked = active.find((k) => k.requestedBy && k.status !== "READY" && sameCarrier(k.carrier, carrier));
  if (asked) {
    return toGraphQL(await answer(asked, { status: "READY", secret, residentName: me.fullName }, now + ANSWERED_MINUTES * MIN), true);
  }
  if (active.length >= MAX_ACTIVE) throw new ValidationError("Ya tienes varias claves guardadas. Borra una que ya no uses.");

  const expires = endOfDay(now);
  const item = newItem({ buildingId: me.buildingId, unitId: me.unitId, carrier, status: "READY", secret, residentName: me.fullName }, now, expires);
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return toGraphQL(item, true);
}

export async function answerDeliveryKey(event: AppSyncResolverEvent<{ requestId: string; answer: string }>) {
  const me = await myUnit(event);
  const now = Date.now();
  const status = event.arguments.answer;
  if (status !== "ON_MY_WAY" && status !== "NO_KEY") throw new ValidationError("Respuesta no válida.");
  const req = await getKey(me.buildingId, me.unitId, event.arguments.requestId, now);
  if (req.status === "USED") throw new ValidationError("Este paquete ya se recibió.");
  return toGraphQL(await answer(req, { status, residentName: me.fullName }, now + REQUEST_MINUTES * MIN), true);
}

export async function deleteDeliveryKey(event: AppSyncResolverEvent<{ id: string }>) {
  const me = await myUnit(event);
  await docClient.send(
    new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(me.buildingId), SK: sk(me.unitId, event.arguments.id) } }),
  );
  return true;
}

// ─── Guard ───────────────────────────────────────────────────────────────

/**
 * The guard has a carrier asking for a key. Returns the keys the resident left
 * for that carrier or, if there are none, one WAITING request (and the push).
 * `askNew`: the key they had did not work.
 */
export async function requestDeliveryKey(
  event: AppSyncResolverEvent<{ buildingId: string; unitId: string; carrier: string; askNew?: boolean }>,
) {
  const { buildingId, unitId, askNew } = event.arguments;
  const carrier = cleanCarrier(event.arguments.carrier);
  const now = Date.now();
  const guard = actorName(event);
  const mine = (await listUnitKeys(buildingId, unitId, now)).filter((k) => k.status !== "USED" && sameCarrier(k.carrier, carrier));

  if (!askNew) {
    const ready = mine.filter((k) => k.status === "READY");
    if (ready.length) return Promise.all(ready.map(async (k) => toGraphQL(await recordLook(k, guard), true)));
  }
  // Asking twice does not notify twice.
  const waiting = mine.find((k) => k.status === "WAITING");
  if (waiting) return [toGraphQL(waiting, false)];

  const residents = (await listBuildingResidents(buildingId)).filter((r) => r.unitId === unitId);
  if (!residents.length) throw new ValidationError("No hay residentes registrados en ese departamento.");
  const reachable = residents.filter((r) => r.pushToken);

  const item = newItem(
    { buildingId, unitId, carrier, status: "WAITING", requestedBy: guard, residentReachable: reachable.length > 0 },
    now,
    now + REQUEST_MINUTES * MIN,
  );
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await Promise.all(reachable.map((r) => notify(item, r.id)));
  return [toGraphQL(item, false)];
}

/** The guard's screen checks this while it waits. */
export async function getDeliveryKey(event: AppSyncResolverEvent<{ buildingId: string; unitId: string; id: string }>) {
  const { buildingId, unitId, id } = event.arguments;
  const k = await getKey(buildingId, unitId, id, Date.now());
  // A key left ahead is only shown through requestDeliveryKey.
  if (!k.requestedBy && !k.seenBy?.length) return toGraphQL(k, false);
  return toGraphQL(k.status === "READY" ? await recordLook(k, actorName(event)) : k, true);
}

/** used: the package is in. Otherwise the guard gave up: a pending request disappears, a saved key stays. */
export async function closeDeliveryKey(
  event: AppSyncResolverEvent<{ buildingId: string; unitId: string; id: string; used: boolean }>,
) {
  const { buildingId, unitId, id, used } = event.arguments;
  const now = Date.now();
  const Key = { PK: PK.building(buildingId), SK: sk(unitId, id) };
  try {
    if (used) {
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key,
          UpdateExpression: "SET #s = :used, usedAt = :at, expiresAt = :exp, #ttl = :ttl REMOVE secret",
          ConditionExpression: "attribute_exists(PK)",
          ExpressionAttributeNames: { "#s": "status", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":used": "USED",
            ":at": new Date(now).toISOString(),
            ":exp": new Date(now + USED_DAYS * 1440 * MIN).toISOString(),
            ":ttl": epoch(now + USED_DAYS * 1440 * MIN),
          },
        }),
      );
    } else {
      await docClient.send(
        new DeleteCommand({
          TableName: TABLE_NAME,
          Key,
          ConditionExpression: "attribute_exists(requestedBy) AND #s <> :ready AND #s <> :used",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":ready": "READY", ":used": "USED" },
        }),
      );
    }
  } catch (err: any) {
    if (err?.name !== "ConditionalCheckFailedException") throw err;
  }
  return true;
}

// ─── Storage ─────────────────────────────────────────────────────────────

function newItem(
  f: Pick<DeliveryKeyItem, "buildingId" | "unitId" | "carrier" | "status"> & Partial<DeliveryKeyItem>,
  now: number,
  expires: number,
): DeliveryKeyItem {
  const id = randomUUID();
  return {
    PK: PK.building(f.buildingId),
    SK: sk(f.unitId, id),
    entityType: "DELIVERY_KEY",
    id,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(expires).toISOString(),
    ttl: epoch(expires),
    ...f,
  };
}

async function answer(
  k: DeliveryKeyItem,
  a: { status: DeliveryKeyStatus; secret?: string; residentName: string },
  expires: number,
): Promise<DeliveryKeyItem> {
  try {
    const r = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: k.PK, SK: k.SK },
        UpdateExpression: `SET #s = :s, residentName = :n, expiresAt = :exp, #ttl = :ttl${a.secret ? ", secret = :k" : " REMOVE secret"}`,
        // The guard may have closed it a moment ago.
        ConditionExpression: "attribute_exists(PK) AND #s <> :used",
        ExpressionAttributeNames: { "#s": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":s": a.status,
          ":n": a.residentName,
          ":exp": new Date(expires).toISOString(),
          ":ttl": epoch(expires),
          ":used": "USED",
          ...(a.secret ? { ":k": a.secret } : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return r.Attributes as DeliveryKeyItem;
  } catch (err: any) {
    if (err?.name === "ConditionalCheckFailedException") throw new ValidationError("La caseta ya cerró esta solicitud.");
    throw err;
  }
}

/** Written before the key is handed out: no record, no key. */
async function recordLook(k: DeliveryKeyItem, guard: string): Promise<DeliveryKeyItem> {
  if (k.seenBy?.includes(guard)) return k;
  try {
    const r = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: k.PK, SK: k.SK },
        UpdateExpression: "SET seenBy = list_append(if_not_exists(seenBy, :none), :g)",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: { ":none": [], ":g": [guard] },
        ReturnValues: "ALL_NEW",
      }),
    );
    return r.Attributes as DeliveryKeyItem;
  } catch (err: any) {
    if (err?.name === "ConditionalCheckFailedException") throw new ValidationError("El residente borró esta clave.");
    throw err;
  }
}

async function notify(k: DeliveryKeyItem, residentId: string): Promise<void> {
  if (!process.env.NOTIFICATION_TOPIC_ARN) return;
  try {
    await sns.send(
      new PublishCommand({
        TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
        Subject: "UrbantIA:DELIVERY_KEY_REQUEST",
        Message: JSON.stringify({ type: "DELIVERY_KEY_REQUEST", buildingId: k.buildingId, residentId, requestId: k.id, carrier: k.carrier }),
      }),
    );
  } catch (err) {
    // The guard still has the intercom, and the request shows in the resident's app.
    console.error("[delivery-key] publish failed:", err);
  }
}
