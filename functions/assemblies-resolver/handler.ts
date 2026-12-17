/**
 * UrbantIA — assemblies-resolver Lambda Handler
 *
 * Digital condominium assemblies: convocation, attendance, weighted voting
 * (by ownership percentage / indiviso) and results for the acta.
 *
 * Admin:    createAssembly, updateAssembly, deleteAssembly, setAssemblyStatus,
 *           recordVote (in-person / proxy), markAttendance,
 *           listUnitOwnership, setUnitOwnership
 * Resident: castVote, checkInAssembly (unit taken from the token)
 * Both:     listAssemblies, getAssembly, getAssemblyResults
 *           (residents only see their own building and never drafts)
 *
 * Keys (single table, PK = BLDG#<b>):
 *   ASMB#<id>                     assembly (agenda embedded)
 *   AVOTE#<asm>#<item>#<unit>     one vote per unit per agenda item (re-voting overwrites)
 *   AATT#<asm>#<unit>             attendance (APP or PRESENCIAL)
 *   UNIT#<id>.ownershipPct        indiviso of the unit
 */
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK } from "../shared/constants.js";
import type { AppSyncResolverEvent, UnitItem, ResidentItem } from "../shared/types.js";
import { NotFoundError, ValidationError, UnauthorizedError } from "../shared/errors.js";
import { generateId, now } from "../shared/utils.js";
import { callerGroups, listBuildingResidents } from "../shared/accounts.js";

const sns = new SNSClient({});

type AssemblyType = "ORDINARIA" | "EXTRAORDINARIA";
type AssemblyStatus = "DRAFT" | "CONVOCADA" | "ABIERTA" | "CERRADA";
type Majority = "SIMPLE" | "CALIFICADA";

interface AgendaItem {
  id: string;
  title: string;
  description?: string;
  majority: Majority;
  options: { id: string; label: string }[];
}

interface AssemblyItem {
  PK: string;
  SK: string;
  entityType: "ASSEMBLY";
  id: string;
  buildingId: string;
  title: string;
  type: AssemblyType;
  status: AssemblyStatus;
  scheduledAt: string;
  location?: string;
  description?: string;
  quorumRequired: number;
  agenda: AgendaItem[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  convokedAt?: string;
  openedAt?: string;
  closedAt?: string;
  /** Results frozen at close, so later indiviso edits don't rewrite history. */
  finalResults?: AssemblyResults;
}

interface VoteItem {
  PK: string;
  SK: string;
  entityType: "ASSEMBLY_VOTE";
  assemblyId: string;
  itemId: string;
  unitId: string;
  optionId: string;
  mode: "APP" | "PRESENCIAL";
  votedBy: string;
  votedAt: string;
}

interface AttendanceItem {
  PK: string;
  SK: string;
  entityType: "ASSEMBLY_ATTENDANCE";
  assemblyId: string;
  unitId: string;
  mode: "APP" | "PRESENCIAL";
  name: string;
  at: string;
}

interface OptionResult { optionId: string; label: string; votes: number; weight: number; pctOfCast: number }
interface ItemResult {
  itemId: string;
  title: string;
  majority: Majority;
  options: OptionResult[];
  castUnits: number;
  castWeight: number;
  winnerOptionId: string | null;
  winnerLabel: string | null;
  decided: boolean;
}
interface Attendee { unitId: string; towerName?: string; unitNumber?: string; name: string; weight: number; mode: string; at: string }
interface AssemblyResults {
  assemblyId: string;
  weighting: "INDIVISO" | "EQUAL";
  totalUnits: number;
  presentUnits: number;
  presentWeight: number;
  quorumRequired: number;
  quorumReached: boolean;
  items: ItemResult[];
  attendees: Attendee[];
  final: boolean;
  computedAt: string;
}

const SKA = {
  assembly: (id: string) => `ASMB#${id}`,
  vote: (a: string, i: string, u: string) => `AVOTE#${a}#${i}#${u}`,
  votePrefix: (a: string) => `AVOTE#${a}#`,
  att: (a: string, u: string) => `AATT#${a}#${u}`,
  attPrefix: (a: string) => `AATT#${a}#`,
};

const DEFAULT_OPTIONS = ["A favor", "En contra", "Abstención"];
const isAbstention = (label: string) => /^abst/i.test(label.trim());

// ─── Auth ───────────────────────────────────────────────────

function isAdmin(event: AppSyncResolverEvent<any>) {
  return callerGroups(event).includes("admins");
}

function requireAdmin(event: AppSyncResolverEvent<any>) {
  if (!isAdmin(event)) throw new UnauthorizedError("requires an admin account");
}

function claim(event: AppSyncResolverEvent<any>, name: string): string | undefined {
  const v = (event.identity?.claims || {})[name];
  return typeof v === "string" && v ? v : undefined;
}

/** Admins see any building; anyone else only the building in their token. */
function requireMember(event: AppSyncResolverEvent<any>, buildingId: string) {
  if (isAdmin(event)) return;
  const own = claim(event, "custom:buildingId");
  if (!own || own !== buildingId) throw new UnauthorizedError("not your building");
}

async function currentResident(event: AppSyncResolverEvent<any>): Promise<ResidentItem> {
  const buildingId = claim(event, "custom:buildingId");
  const residentId = claim(event, "custom:residentId");
  if (!callerGroups(event).includes("residentes") || !buildingId || !residentId) {
    throw new UnauthorizedError("requires a resident account linked to a unit");
  }
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  if (!Item) throw new NotFoundError("Resident", residentId);
  return Item as ResidentItem;
}

// ─── Handler ────────────────────────────────────────────────

export const handler = async (event: AppSyncResolverEvent<any>): Promise<unknown> => {
  const a = (event.arguments || {}) as Record<string, any>;
  switch (event.info.fieldName) {
    case "listAssemblies":
      requireMember(event, a.buildingId);
      return listAssemblies(event, a.buildingId);
    case "getAssembly":
      requireMember(event, a.buildingId);
      return getAssemblyOut(event, a.buildingId, a.id);
    case "getAssemblyResults":
      requireMember(event, a.buildingId);
      return getAssemblyResults(event, a.buildingId, a.id);
    case "createAssembly":
      requireAdmin(event);
      return createAssembly(event, a.input);
    case "updateAssembly":
      requireAdmin(event);
      return updateAssembly(a.input);
    case "deleteAssembly":
      requireAdmin(event);
      return deleteAssembly(a.buildingId, a.id);
    case "setAssemblyStatus":
      requireAdmin(event);
      return setAssemblyStatus(a.buildingId, a.id, a.status);
    case "castVote":
      return castVote(event, a.input);
    case "checkInAssembly":
      return checkInAssembly(event, a.assemblyId);
    case "recordVote":
      requireAdmin(event);
      return recordVote(event, a.input);
    case "markAttendance":
      requireAdmin(event);
      return markAttendance(a.buildingId, a.assemblyId, a.unitId, !!a.present);
    case "listUnitOwnership":
      requireAdmin(event);
      return listUnitOwnership(a.buildingId);
    case "setUnitOwnership":
      requireAdmin(event);
      return setUnitOwnership(a.buildingId, a.items || []);
    default:
      throw new Error(`Unknown field: ${event.info.fieldName}`);
  }
};

// ─── Data access ────────────────────────────────────────────

async function queryAll<T>(buildingId: string, prefix: string): Promise<T[]> {
  const out: T[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": prefix },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as T[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

async function getAssembly(buildingId: string, id: string): Promise<AssemblyItem> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SKA.assembly(id) } }),
  );
  if (!Item) throw new NotFoundError("Assembly", id);
  return Item as AssemblyItem;
}

type WeightedUnit = UnitItem & { ownershipPct?: number };

/** Unit weights in percent (sum = 100). Indiviso when every unit has one; otherwise equal. */
function unitWeights(units: WeightedUnit[]): { weights: Map<string, number>; weighting: "INDIVISO" | "EQUAL" } {
  const weights = new Map<string, number>();
  const all = units.length > 0 && units.every((u) => typeof u.ownershipPct === "number" && u.ownershipPct > 0);
  if (all) {
    const sum = units.reduce((s, u) => s + (u.ownershipPct as number), 0);
    for (const u of units) weights.set(u.id, ((u.ownershipPct as number) / sum) * 100);
    return { weights, weighting: "INDIVISO" };
  }
  for (const u of units) weights.set(u.id, units.length ? 100 / units.length : 0);
  return { weights, weighting: "EQUAL" };
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

// ─── Output ─────────────────────────────────────────────────

function assemblyOut(a: AssemblyItem, myVotes?: { itemId: string; optionId: string }[], myAttendance?: boolean) {
  return {
    id: a.id,
    buildingId: a.buildingId,
    title: a.title,
    type: a.type,
    status: a.status,
    scheduledAt: a.scheduledAt,
    location: a.location ?? null,
    description: a.description ?? null,
    quorumRequired: a.quorumRequired,
    agenda: a.agenda.map((i) => ({ ...i, description: i.description ?? null })),
    createdAt: a.createdAt,
    convokedAt: a.convokedAt ?? null,
    openedAt: a.openedAt ?? null,
    closedAt: a.closedAt ?? null,
    myVotes: myVotes ?? null,
    myAttendance: myAttendance ?? null,
  };
}

async function myParticipation(event: AppSyncResolverEvent<any>, a: AssemblyItem) {
  if (!callerGroups(event).includes("residentes")) return { votes: undefined, attended: undefined };
  const res = await currentResident(event);
  const votes = (await queryAll<VoteItem>(a.buildingId, SKA.votePrefix(a.id)))
    .filter((v) => v.unitId === res.unitId)
    .map((v) => ({ itemId: v.itemId, optionId: v.optionId }));
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(a.buildingId), SK: SKA.att(a.id, res.unitId) } }),
  );
  return { votes, attended: !!Item };
}

// ─── Queries ────────────────────────────────────────────────

async function listAssemblies(event: AppSyncResolverEvent<any>, buildingId: string) {
  const items = await queryAll<AssemblyItem>(buildingId, "ASMB#");
  const visible = isAdmin(event) ? items : items.filter((a) => a.status !== "DRAFT");
  visible.sort((x, y) => y.scheduledAt.localeCompare(x.scheduledAt));
  return visible.map((a) => assemblyOut(a));
}

async function getAssemblyOut(event: AppSyncResolverEvent<any>, buildingId: string, id: string) {
  const a = await getAssembly(buildingId, id);
  if (a.status === "DRAFT" && !isAdmin(event)) throw new NotFoundError("Assembly", id);
  const p = await myParticipation(event, a);
  return assemblyOut(a, p.votes, p.attended);
}

async function computeResults(a: AssemblyItem): Promise<AssemblyResults> {
  const [units, votes, att, residents] = await Promise.all([
    queryAll<WeightedUnit>(a.buildingId, "UNIT#"),
    queryAll<VoteItem>(a.buildingId, SKA.votePrefix(a.id)),
    queryAll<AttendanceItem>(a.buildingId, SKA.attPrefix(a.id)),
    listBuildingResidents(a.buildingId),
  ]);
  const { weights, weighting } = unitWeights(units);
  const unitById = new Map(units.map((u) => [u.id, u]));
  const nameByUnit = new Map<string, string>();
  for (const r of residents) if (!nameByUnit.has(r.unitId)) nameByUnit.set(r.unitId, r.fullName);

  // Attendance: explicit records plus any unit that voted (voting implies presence).
  const present = new Map<string, Attendee>();
  const addPresent = (unitId: string, mode: string, name: string, at: string) => {
    if (present.has(unitId) || !weights.has(unitId)) return;
    const u = unitById.get(unitId);
    present.set(unitId, {
      unitId,
      towerName: u?.towerName,
      unitNumber: u?.number,
      name: name || nameByUnit.get(unitId) || "",
      weight: round(weights.get(unitId) || 0),
      mode,
      at,
    });
  };
  for (const t of att) addPresent(t.unitId, t.mode, t.name, t.at);
  for (const v of votes) addPresent(v.unitId, v.mode, v.votedBy, v.votedAt);
  const presentWeight = [...present.values()].reduce((s, p) => s + (weights.get(p.unitId) || 0), 0);

  const items: ItemResult[] = a.agenda.map((item) => {
    const iv = votes.filter((v) => v.itemId === item.id && weights.has(v.unitId));
    const opts = item.options.map((o) => {
      const ov = iv.filter((v) => v.optionId === o.id);
      return { optionId: o.id, label: o.label, votes: ov.length, weight: ov.reduce((s, v) => s + (weights.get(v.unitId) || 0), 0) };
    });
    // Abstentions count as present but not toward the decision.
    const deciding = opts.filter((o) => !isAbstention(o.label));
    const castWeight = deciding.reduce((s, o) => s + o.weight, 0);
    const top = [...deciding].sort((x, y) => y.weight - x.weight);
    const tie = top.length > 1 && top[0].weight === top[1].weight;
    const winner = top[0] && top[0].weight > 0 && !tie ? top[0] : null;
    const decided = !!winner && (item.majority === "CALIFICADA" ? winner.weight >= 75 : winner.weight > castWeight / 2);
    return {
      itemId: item.id,
      title: item.title,
      majority: item.majority,
      options: opts.map((o) => ({
        ...o,
        weight: round(o.weight),
        pctOfCast: castWeight && !isAbstention(o.label) ? round((o.weight / castWeight) * 100, 2) : 0,
      })),
      castUnits: iv.length,
      castWeight: round(castWeight),
      winnerOptionId: winner?.optionId ?? null,
      winnerLabel: winner?.label ?? null,
      decided,
    };
  });

  const attendees = [...present.values()].sort(
    (x, y) => (x.towerName || "").localeCompare(y.towerName || "") || (x.unitNumber || "").localeCompare(y.unitNumber || "", undefined, { numeric: true }),
  );
  return {
    assemblyId: a.id,
    weighting,
    totalUnits: units.length,
    presentUnits: present.size,
    presentWeight: round(presentWeight),
    quorumRequired: a.quorumRequired,
    quorumReached: presentWeight + 1e-9 >= a.quorumRequired,
    items,
    attendees,
    final: false,
    computedAt: now(),
  };
}

async function getAssemblyResults(event: AppSyncResolverEvent<any>, buildingId: string, id: string) {
  const a = await getAssembly(buildingId, id);
  if (a.status === "DRAFT" && !isAdmin(event)) throw new NotFoundError("Assembly", id);
  if (a.status === "CERRADA" && a.finalResults) return a.finalResults;
  const r = await computeResults(a);
  // Until close, residents see participation and quorum only: no attendee
  // list and no partial tallies (they could sway the remaining voters).
  if (!isAdmin(event)) {
    r.attendees = [];
    r.items = r.items.map((it) => ({
      ...it,
      options: it.options.map((o) => ({ ...o, votes: 0, weight: 0, pctOfCast: 0 })),
      castWeight: 0,
      winnerOptionId: null,
      winnerLabel: null,
      decided: false,
    }));
  }
  return r;
}

// ─── Admin: assemblies ──────────────────────────────────────

function normalizeAgenda(raw: any[]): AgendaItem[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError("agenda needs at least one item");
  if (raw.length > 30) throw new ValidationError("agenda: max 30 items");
  return raw.map((it, idx) => {
    const title = String(it?.title || "").trim();
    if (title.length < 3) throw new ValidationError(`agenda item ${idx + 1}: title is required`);
    const labels: string[] = (Array.isArray(it.options) && it.options.length ? it.options : DEFAULT_OPTIONS)
      .map((l: unknown) => String(l).trim())
      .filter(Boolean);
    if (labels.length < 2 || labels.length > 10) throw new ValidationError(`agenda item ${idx + 1}: 2–10 options`);
    if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) {
      throw new ValidationError(`agenda item ${idx + 1}: duplicate options`);
    }
    return {
      id: it.id && /^[\w-]{1,40}$/.test(it.id) ? it.id : generateId(),
      title: title.slice(0, 200),
      description: it.description ? String(it.description).trim().slice(0, 2000) : undefined,
      majority: it.majority === "CALIFICADA" ? "CALIFICADA" : "SIMPLE",
      options: labels.map((label, i) => ({ id: `o${i + 1}`, label: label.slice(0, 80) })),
    };
  });
}

function validQuorum(q: unknown, type: AssemblyType): number {
  if (q === undefined || q === null) return type === "EXTRAORDINARIA" ? 75 : 50;
  const n = Number(q);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new ValidationError("quorumRequired must be 0–100");
  return n;
}

async function createAssembly(event: AppSyncResolverEvent<any>, input: any) {
  if (!input?.buildingId) throw new ValidationError("buildingId is required");
  const title = String(input.title || "").trim();
  if (title.length < 3) throw new ValidationError("title is required");
  if (!input.scheduledAt || isNaN(Date.parse(input.scheduledAt))) throw new ValidationError("scheduledAt is required");
  const type: AssemblyType = input.type === "EXTRAORDINARIA" ? "EXTRAORDINARIA" : "ORDINARIA";
  const ts = now();
  const id = generateId();
  const item: AssemblyItem = {
    PK: PK.building(input.buildingId),
    SK: SKA.assembly(id),
    entityType: "ASSEMBLY",
    id,
    buildingId: input.buildingId,
    title: title.slice(0, 200),
    type,
    status: "DRAFT",
    scheduledAt: new Date(input.scheduledAt).toISOString(),
    location: input.location?.trim() || undefined,
    description: input.description?.trim() || undefined,
    quorumRequired: validQuorum(input.quorumRequired, type),
    agenda: normalizeAgenda(input.agenda),
    createdBy: event.identity?.sub ?? "admin",
    createdAt: ts,
    updatedAt: ts,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return assemblyOut(item);
}

async function updateAssembly(input: any) {
  const a = await getAssembly(input.buildingId, input.id);
  if (a.status !== "DRAFT" && a.status !== "CONVOCADA") {
    throw new ValidationError("Solo se puede editar una asamblea antes de abrir la votación.");
  }
  const type: AssemblyType = input.type ? (input.type === "EXTRAORDINARIA" ? "EXTRAORDINARIA" : "ORDINARIA") : a.type;
  const next: AssemblyItem = {
    ...a,
    title: input.title !== undefined ? String(input.title).trim().slice(0, 200) || a.title : a.title,
    type,
    scheduledAt: input.scheduledAt && !isNaN(Date.parse(input.scheduledAt)) ? new Date(input.scheduledAt).toISOString() : a.scheduledAt,
    location: input.location !== undefined ? input.location?.trim() || undefined : a.location,
    description: input.description !== undefined ? input.description?.trim() || undefined : a.description,
    quorumRequired: input.quorumRequired !== undefined ? validQuorum(input.quorumRequired, type) : a.quorumRequired,
    agenda: input.agenda ? normalizeAgenda(input.agenda) : a.agenda,
    updatedAt: now(),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: next }));
  return assemblyOut(next);
}

async function deleteAssembly(buildingId: string, id: string) {
  const a = await getAssembly(buildingId, id);
  if (a.status !== "DRAFT") throw new ValidationError("Solo se pueden eliminar borradores.");
  await docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: a.PK, SK: a.SK } }));
  return true;
}

const TRANSITIONS: Record<AssemblyStatus, AssemblyStatus[]> = {
  DRAFT: ["CONVOCADA"],
  CONVOCADA: ["ABIERTA", "DRAFT"],
  ABIERTA: ["CERRADA"],
  CERRADA: [],
};

async function setAssemblyStatus(buildingId: string, id: string, status: AssemblyStatus) {
  const a = await getAssembly(buildingId, id);
  if (!TRANSITIONS[a.status].includes(status)) {
    throw new ValidationError(`No se puede pasar de ${a.status} a ${status}.`);
  }
  const ts = now();
  const next: AssemblyItem = { ...a, status, updatedAt: ts };
  if (status === "CONVOCADA") next.convokedAt = ts;
  if (status === "ABIERTA") next.openedAt = ts;
  if (status === "CERRADA") {
    next.closedAt = ts;
    next.finalResults = { ...(await computeResults(a)), final: true, computedAt: ts };
  }
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: next,
      // Guard against two admins changing status at once.
      ConditionExpression: "#s = :prev",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":prev": a.status },
    }),
  );

  const when = new Date(a.scheduledAt).toLocaleString("es-MX", {
    timeZone: "America/Mexico_City",
    dateStyle: "medium",
    timeStyle: "short",
  });
  if (status === "CONVOCADA") await notify(buildingId, `Convocatoria: ${a.title}`, `Asamblea ${a.type.toLowerCase()} el ${when}. Revisa el orden del día en la app.`);
  if (status === "ABIERTA") await notify(buildingId, `Votación abierta: ${a.title}`, "Ya puedes emitir tu voto desde la app.");
  if (status === "CERRADA") await notify(buildingId, `Resultados: ${a.title}`, "La votación cerró. Consulta los resultados en la app.");
  return assemblyOut(next);
}

async function notify(buildingId: string, title: string, body: string) {
  if (!process.env.NOTIFICATION_TOPIC_ARN) return;
  try {
    await sns.send(
      new PublishCommand({
        TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
        Subject: "UrbantIA:ANNOUNCEMENT",
        Message: JSON.stringify({ type: "ANNOUNCEMENT", buildingId, title, body }),
      }),
    );
  } catch (err) {
    console.error("[assemblies] notify failed:", err);
  }
}

// ─── Voting ─────────────────────────────────────────────────

function checkVote(a: AssemblyItem, itemId: string, optionId: string) {
  if (a.status !== "ABIERTA") throw new ValidationError("La votación no está abierta.");
  const item = a.agenda.find((i) => i.id === itemId);
  if (!item) throw new ValidationError("Punto del orden del día no encontrado.");
  if (!item.options.some((o) => o.id === optionId)) throw new ValidationError("Opción no válida.");
}

async function putVote(a: AssemblyItem, unitId: string, itemId: string, optionId: string, mode: "APP" | "PRESENCIAL", votedBy: string) {
  const vote: VoteItem = {
    PK: PK.building(a.buildingId),
    SK: SKA.vote(a.id, itemId, unitId),
    entityType: "ASSEMBLY_VOTE",
    assemblyId: a.id,
    itemId,
    unitId,
    optionId,
    mode,
    votedBy,
    votedAt: now(),
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: vote }));
  return { itemId, optionId };
}

async function castVote(event: AppSyncResolverEvent<any>, input: any) {
  const res = await currentResident(event);
  const a = await getAssembly(res.buildingId, input.assemblyId);
  checkVote(a, input.itemId, input.optionId);
  await ensureAttendance(a, res.unitId, "APP", res.fullName);
  return putVote(a, res.unitId, input.itemId, input.optionId, "APP", res.fullName);
}

async function checkInAssembly(event: AppSyncResolverEvent<any>, assemblyId: string) {
  const res = await currentResident(event);
  const a = await getAssembly(res.buildingId, assemblyId);
  if (a.status !== "ABIERTA") throw new ValidationError("La asamblea no está abierta.");
  await ensureAttendance(a, res.unitId, "APP", res.fullName);
  return true;
}

async function ensureAttendance(a: AssemblyItem, unitId: string, mode: "APP" | "PRESENCIAL", name: string) {
  const item: AttendanceItem = {
    PK: PK.building(a.buildingId),
    SK: SKA.att(a.id, unitId),
    entityType: "ASSEMBLY_ATTENDANCE",
    assemblyId: a.id,
    unitId,
    mode,
    name,
    at: now(),
  };
  try {
    await docClient.send(
      new PutCommand({ TableName: TABLE_NAME, Item: item, ConditionExpression: "attribute_not_exists(SK)" }),
    );
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") throw e;
  }
}

async function unitInBuilding(buildingId: string, unitId: string): Promise<WeightedUnit> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.unit(unitId) } }),
  );
  if (!Item) throw new NotFoundError("Unit", unitId);
  return Item as WeightedUnit;
}

async function recordVote(event: AppSyncResolverEvent<any>, input: any) {
  const a = await getAssembly(input.buildingId, input.assemblyId);
  checkVote(a, input.itemId, input.optionId);
  await unitInBuilding(input.buildingId, input.unitId);
  const who = String(input.voterName || "").trim() || "Presencial";
  await ensureAttendance(a, input.unitId, "PRESENCIAL", who);
  return putVote(a, input.unitId, input.itemId, input.optionId, "PRESENCIAL", `${who} (registrado por ${event.identity?.username ?? "admin"})`);
}

async function markAttendance(buildingId: string, assemblyId: string, unitId: string, present: boolean) {
  const a = await getAssembly(buildingId, assemblyId);
  if (a.status !== "ABIERTA") throw new ValidationError("La asamblea no está abierta.");
  await unitInBuilding(buildingId, unitId);
  if (present) {
    const residents = (await listBuildingResidents(buildingId)).filter((r) => r.unitId === unitId);
    await ensureAttendance(a, unitId, "PRESENCIAL", residents[0]?.fullName ?? "");
  } else {
    const voted = (await queryAll<VoteItem>(buildingId, SKA.votePrefix(a.id))).some((v) => v.unitId === unitId);
    if (voted) throw new ValidationError("La unidad ya votó; no se puede quitar su asistencia.");
    await docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SKA.att(a.id, unitId) } }));
  }
  return true;
}

// ─── Indiviso ───────────────────────────────────────────────

async function listUnitOwnership(buildingId: string) {
  const [units, residents] = await Promise.all([queryAll<WeightedUnit>(buildingId, "UNIT#"), listBuildingResidents(buildingId)]);
  const nameByUnit = new Map<string, string>();
  for (const r of residents) if (!nameByUnit.has(r.unitId)) nameByUnit.set(r.unitId, r.fullName);
  return units
    .map((u) => ({
      unitId: u.id,
      towerName: u.towerName ?? null,
      unitNumber: u.number,
      ownershipPct: typeof u.ownershipPct === "number" ? u.ownershipPct : null,
      residentName: nameByUnit.get(u.id) ?? null,
    }))
    .sort((x, y) => (x.towerName || "").localeCompare(y.towerName || "") || x.unitNumber.localeCompare(y.unitNumber, undefined, { numeric: true }));
}

async function setUnitOwnership(buildingId: string, items: { unitId: string; ownershipPct: number | null }[]) {
  if (items.length > 2000) throw new ValidationError("too many units");
  const units = new Map((await queryAll<WeightedUnit>(buildingId, "UNIT#")).map((u) => [u.id, u]));
  for (const it of items) {
    if (!units.has(it.unitId)) throw new NotFoundError("Unit", it.unitId);
    if (it.ownershipPct !== null && (!Number.isFinite(it.ownershipPct) || it.ownershipPct < 0 || it.ownershipPct > 100)) {
      throw new ValidationError("ownershipPct must be 0–100");
    }
  }
  for (const it of items) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.unit(it.unitId) },
        ...(it.ownershipPct === null
          ? { UpdateExpression: "REMOVE ownershipPct" }
          : { UpdateExpression: "SET ownershipPct = :p", ExpressionAttributeValues: { ":p": it.ownershipPct } }),
        ConditionExpression: "attribute_exists(SK)",
      }),
    );
  }
  return listUnitOwnership(buildingId);
}

