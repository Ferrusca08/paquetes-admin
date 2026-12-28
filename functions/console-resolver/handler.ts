/**
 * UrbantIA console: the operator's view of every condominium.
 *
 *   - Tenants: plan, status (active / suspended), contact, contracted units.
 *   - Usage per month, what each building pays and what it costs in AWS.
 *   - Failures: server errors (errlog.ts) and errors reported by the app/panel.
 *   - Support tickets opened by building administrators.
 *
 * Creating a building, setting its plan and inviting its first administrator
 * reuse admin-resolver (createBuilding, setBuildingPlan, addBuildingAdmin).
 *
 * Items:
 *   BLDG#<b> / META                 status, contractedUnits, contact*, notes (on the building)
 *   BLDG#<b> / USAGE#<YYYY-MM>      counters (usage.ts)
 *   BLDG#<b> / ERR#<time>#<rand>    failures, 90 days (errlog.ts)
 *   BLDG#<b> / TICKET#<id>          support ticket; gsi1pk SUPPORT#<status>, gsi1sk createdAt
 *   PLATFORM / AWSBILL#<YYYY-MM>    Cost Explorer total, refreshed every 12 h
 *   ERRQ#<sub> / <date>             client error reports per user per day (rate limit)
 */
import { BatchGetCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK, GSI_NAMES } from "../shared/constants.js";
import type { AppSyncResolverEvent } from "../shared/types.js";
import { authorize, caller, canAdmin, ADMIN_SK_PREFIX, type Policy } from "../shared/authz.js";
import { ValidationError, NotFoundError } from "../shared/errors.js";
import { planOf, forgetPlan } from "../shared/modules.js";
import { monthKey, usageOf, SK_USAGE, type Usage } from "../shared/usage.js";
import { billFor, awsCostFor } from "../shared/pricing.js";
import { logError, withErrorLog, ERR_PREFIX, PLATFORM_PK, type ErrorSource } from "../shared/errlog.js";

const POLICY: Policy = {
  consoleOverview: "superadmin",
  consoleTenant: "superadmin",
  listTenantErrors: "superadmin",
  consoleAwsBill: "superadmin",
  listAllSupportTickets: "superadmin",
  setTenantInfo: "superadmin",
  setSupportTicketStatus: "superadmin",
  // Building administrators open tickets and read the answers, even while suspended.
  createSupportTicket: { rule: "admin", whenSuspended: true },
  listSupportTickets: { rule: "admin", whenSuspended: true },
  replySupportTicket: { rule: "admin", whenSuspended: true },
  // Anyone signed in; the handler decides which building it belongs to.
  reportClientError: { rule: "authenticated", whenSuspended: true },
};

const TICKET_STATUS = ["OPEN", "IN_REVIEW", "RESOLVED"] as const;
type TicketStatus = (typeof TICKET_STATUS)[number];
const TICKET_CATEGORY = ["FAILURE", "QUESTION", "PLAN_CHANGE", "OTHER"] as const;
const SK_TICKET = (id: string) => `TICKET#${id}`;
const isMonth = (m: unknown): m is string => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

// ─── Reads shared by the overview and the detail ───────────────────────────

interface BuildingMeta {
  id: string; name: string; address: string; createdAt: string; updatedAt?: string;
  plan?: unknown; status?: string; contractedUnits?: number | null;
  contactName?: string | null; contactEmail?: string | null; contactPhone?: string | null; notes?: string | null;
}

async function allBuildings(): Promise<BuildingMeta[]> {
  const out: BuildingMeta[] = [];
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
    out.push(...((page.Items as BuildingMeta[]) || []));
    start = page.LastEvaluatedKey;
  } while (start);
  return out.sort((a, b) => (a.name || "").localeCompare(b.name || "", "es"));
}

async function getBuilding(id: string): Promise<BuildingMeta> {
  const r = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(id), SK: SK.meta } }));
  if (!r.Item) throw new NotFoundError("Building", id);
  return r.Item as BuildingMeta;
}

/** Counts items under a prefix; `withField` also counts those that have that attribute. */
async function countPrefix(buildingId: string, prefix: string, withField?: string): Promise<{ n: number; withField: number }> {
  let n = 0, w = 0;
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": prefix },
        ...(withField
          ? { ProjectionExpression: "#f", ExpressionAttributeNames: { "#f": withField } }
          : { Select: "COUNT" as const }),
        ExclusiveStartKey: start,
      }),
    );
    n += r.Count || 0;
    if (withField) w += (r.Items || []).filter((i) => !!i[withField]).length;
    start = r.LastEvaluatedKey;
  } while (start);
  return { n, withField: w };
}

async function usageFor(ids: string[], month: string): Promise<Map<string, Usage>> {
  const out = new Map<string, Usage>();
  for (let i = 0; i < ids.length; i += 100) {
    let keys: Record<string, unknown>[] | undefined = ids.slice(i, i + 100).map((id) => ({ PK: PK.building(id), SK: SK_USAGE(month) }));
    for (let tries = 0; keys && keys.length && tries < 5; tries++) {
      const r: any = await docClient.send(new BatchGetCommand({ RequestItems: { [TABLE_NAME]: { Keys: keys } } }));
      for (const it of r.Responses?.[TABLE_NAME] || []) out.set(String(it.PK).slice(5), usageOf(it));
      keys = r.UnprocessedKeys?.[TABLE_NAME]?.Keys;
    }
  }
  for (const id of ids) if (!out.has(id)) out.set(id, usageOf(null));
  return out;
}

async function openTickets(buildingId: string): Promise<number> {
  let n = 0;
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        FilterExpression: "#s <> :done",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "TICKET#", ":done": "RESOLVED" },
        Select: "COUNT",
        ExclusiveStartKey: start,
      }),
    );
    n += r.Count || 0;
    start = r.LastEvaluatedKey;
  } while (start);
  return n;
}

async function lastError(buildingId: string): Promise<string | null> {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": ERR_PREFIX },
      ProjectionExpression: "createdAt",
      ScanIndexForward: false,
      Limit: 1,
    }),
  );
  return (r.Items?.[0]?.createdAt as string) || null;
}

async function summary(b: BuildingMeta, usage: Usage) {
  const [units, residents, admins, tickets, lastErrorAt] = await Promise.all([
    countPrefix(b.id, "UNIT#"),
    countPrefix(b.id, "RES#", "pushToken"),
    countPrefix(b.id, ADMIN_SK_PREFIX),
    openTickets(b.id),
    lastError(b.id),
  ]);
  const plan = planOf(b as { plan?: any });
  const billedUnits = b.contractedUnits && b.contractedUnits > 0 ? b.contractedUnits : units.n;
  const bill = billFor(plan, billedUnits, plan.adminSeats ?? admins.n);
  return {
    building: toBuilding(b),
    status: b.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
    contractedUnits: b.contractedUnits ?? null,
    contactName: b.contactName ?? null,
    contactEmail: b.contactEmail ?? null,
    contactPhone: b.contactPhone ?? null,
    notes: b.notes ?? null,
    units: units.n,
    residents: residents.n,
    residentsWithApp: residents.withField,
    admins: admins.n,
    usage,
    bill,
    awsCost: awsCostFor(usage),
    openTickets: tickets,
    lastErrorAt,
  };
}

function toBuilding(b: BuildingMeta) {
  return { id: b.id, name: b.name, address: b.address, createdAt: b.createdAt, updatedAt: b.updatedAt || b.createdAt, plan: planOf(b as { plan?: any }) };
}

// ─── Console queries ────────────────────────────────────────────────────────

async function consoleOverview(event: AppSyncResolverEvent<{ month?: string }>) {
  const month = isMonth(event.arguments.month) ? event.arguments.month : monthKey();
  const buildings = await allBuildings();
  const usage = await usageFor(buildings.map((b) => b.id), month);
  // A few buildings at a time: each summary runs five small queries.
  const tenants: any[] = [];
  for (let i = 0; i < buildings.length; i += 8) {
    tenants.push(...(await Promise.all(buildings.slice(i, i + 8).map((b) => summary(b, usage.get(b.id)!)))));
  }
  const sum = (f: (t: any) => number) => Math.round(tenants.reduce((s, t) => s + f(t), 0) * 100) / 100;
  return {
    month,
    tenants,
    totals: {
      tenants: tenants.length,
      active: tenants.filter((t) => t.status === "ACTIVE").length,
      units: sum((t) => t.units),
      monthlyRevenue: sum((t) => (t.status === "ACTIVE" ? t.bill.monthly : 0)),
      awsCostUsd: Math.round(sum((t) => t.awsCost.total) * 10000) / 10000,
      errors: sum((t) => t.usage.errors + t.usage.clientErrors),
      openTickets: sum((t) => t.openTickets),
    },
  };
}

async function consoleTenant(event: AppSyncResolverEvent<{ buildingId: string; month?: string; months?: number }>) {
  const { buildingId } = event.arguments;
  const month = isMonth(event.arguments.month) ? event.arguments.month : monthKey();
  const b = await getBuilding(buildingId);
  const months = Math.min(12, Math.max(1, event.arguments.months || 6));
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "USAGE#" },
      ScanIndexForward: false,
      Limit: months + 1,
    }),
  );
  const history = (r.Items || [])
    .map((it) => ({ month: String(it.SK).slice(6), usage: usageOf(it) }))
    .filter((h) => h.month <= month)
    .slice(0, months)
    .map((h) => ({ ...h, awsCost: awsCostFor(h.usage) }));
  const current = history.find((h) => h.month === month)?.usage ?? usageOf(null);
  return {
    ...(await summary(b, current)),
    month,
    pendingInvites: (await countPrefix(buildingId, "RES#", "invitePending")).withField,
    history,
    errors: (await errorsPage(buildingId, 25)).items,
    tickets: await ticketsOf(buildingId),
  };
}

async function errorsPage(buildingId: string, limit: number, nextToken?: string | null, source?: string | null) {
  const pk = buildingId === PLATFORM_PK ? PLATFORM_PK : PK.building(buildingId);
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ...(source ? { FilterExpression: "#src = :src", ExpressionAttributeNames: { "#src": "source" } } : {}),
      ExpressionAttributeValues: { ":pk": pk, ":sk": ERR_PREFIX, ...(source ? { ":src": source } : {}) },
      ScanIndexForward: false,
      Limit: Math.min(100, Math.max(1, limit)),
      ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
    }),
  );
  return {
    items: (r.Items || []).map((e) => ({
      id: String(e.SK).slice(ERR_PREFIX.length),
      buildingId: e.buildingId ?? null,
      source: e.source,
      where: e.where,
      code: e.code ?? null,
      message: e.message,
      role: e.role ?? null,
      userId: e.userId ?? null,
      appVersion: e.appVersion ?? null,
      platform: e.platform ?? null,
      detail: e.detail ?? null,
      createdAt: e.createdAt,
    })),
    nextToken: r.LastEvaluatedKey ? Buffer.from(JSON.stringify(r.LastEvaluatedKey)).toString("base64url") : null,
  };
}

async function listTenantErrors(event: AppSyncResolverEvent<{ buildingId: string; limit?: number; nextToken?: string; source?: string }>) {
  const { buildingId, limit = 50, nextToken, source } = event.arguments;
  if (source && !["server", "app", "panel"].includes(source)) throw new ValidationError("Origen no válido.");
  return errorsPage(buildingId, limit, nextToken, source);
}

/**
 * The real AWS bill of the month (all services), from Cost Explorer. Cached
 * 12 h because every Cost Explorer request is billed. Null when the account
 * has Cost Explorer off or the role cannot read it.
 */
async function consoleAwsBill(event: AppSyncResolverEvent<{ month?: string }>) {
  const month = isMonth(event.arguments.month) ? event.arguments.month : monthKey();
  const key = { PK: PLATFORM_PK, SK: `AWSBILL#${month}` };
  const cached = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: key }));
  if (cached.Item && Date.now() - Date.parse(cached.Item.fetchedAt) < 12 * 3600_000) return billOut(cached.Item);
  try {
    const { CostExplorerClient, GetCostAndUsageCommand } = await import("@aws-sdk/client-cost-explorer");
    const ce = new CostExplorerClient({ region: "us-east-1" });
    const [y, m] = month.split("-").map(Number);
    const end = new Date(Date.UTC(y, m, 1));
    const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1));
    const r = await ce.send(
      new GetCostAndUsageCommand({
        TimePeriod: { Start: `${month}-01`, End: (end < today ? end : today).toISOString().slice(0, 10) },
        Granularity: "MONTHLY",
        Metrics: ["UnblendedCost"],
        GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
      }),
    );
    const services = (r.ResultsByTime?.[0]?.Groups || [])
      .map((g) => ({ service: g.Keys?.[0] || "?", usd: Math.round(Number(g.Metrics?.UnblendedCost?.Amount || 0) * 100) / 100 }))
      .filter((s) => s.usd > 0)
      .sort((a, b) => b.usd - a.usd);
    const item = { ...key, entityType: "AWS_BILL", month, totalUsd: Math.round(services.reduce((s, x) => s + x.usd, 0) * 100) / 100, services, fetchedAt: new Date().toISOString() };
    await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
    return billOut(item);
  } catch (e: any) {
    console.warn("[console] Cost Explorer unavailable:", e?.name, e?.message);
    return cached.Item ? billOut(cached.Item) : null;
  }
}
const billOut = (i: any) => ({ month: i.month, totalUsd: i.totalUsd, services: i.services || [], fetchedAt: i.fetchedAt });

async function setTenantInfo(
  event: AppSyncResolverEvent<{ input: { buildingId: string; status?: string; contractedUnits?: number | null; contactName?: string | null; contactEmail?: string | null; contactPhone?: string | null; notes?: string | null } }>,
) {
  const i = event.arguments.input;
  const sets: string[] = ["updatedAt = :u"];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ":u": new Date().toISOString() };
  const put = (field: string, v: unknown) => { names[`#${field}`] = field; values[`:${field}`] = v; sets.push(`#${field} = :${field}`); };
  if (i.status !== undefined) {
    if (i.status !== "ACTIVE" && i.status !== "SUSPENDED") throw new ValidationError("Estado no válido.");
    put("status", i.status);
  }
  if (i.contractedUnits !== undefined) {
    if (i.contractedUnits !== null && (!Number.isInteger(i.contractedUnits) || i.contractedUnits < 1 || i.contractedUnits > 20000)) throw new ValidationError("Número de departamentos no válido.");
    put("contractedUnits", i.contractedUnits);
  }
  if (i.contactEmail !== undefined && i.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(i.contactEmail.trim())) throw new ValidationError("Correo de contacto no válido.");
  for (const f of ["contactName", "contactEmail", "contactPhone", "notes"] as const) {
    if (i[f] !== undefined) put(f, i[f] ? text(i[f], f === "notes" ? 2000 : 120) : null);
  }
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(i.buildingId), SK: SK.meta },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(PK)",
    }),
  );
  forgetPlan(i.buildingId);
  console.log(JSON.stringify({ event: "tenant_info_changed", buildingId: i.buildingId, by: caller(event).sub, status: i.status }));
  const b = await getBuilding(i.buildingId);
  return summary(b, (await usageFor([b.id], monthKey())).get(b.id)!);
}

// ─── Support tickets ────────────────────────────────────────────────────────

interface TicketItem {
  PK: string; SK: string; id: string; buildingId: string; buildingName?: string;
  subject: string; body: string; category: string; status: TicketStatus;
  createdBy: string; createdByName?: string | null; createdByEmail?: string | null;
  replies: { by: string; name?: string | null; staff: boolean; text: string; at: string }[];
  createdAt: string; updatedAt: string; gsi1pk: string; gsi1sk: string;
}

const ticketOut = (t: TicketItem) => ({
  id: t.id, buildingId: t.buildingId, buildingName: t.buildingName ?? null, subject: t.subject, body: t.body,
  category: t.category, status: t.status, createdByName: t.createdByName ?? null, createdByEmail: t.createdByEmail ?? null,
  replies: t.replies || [], createdAt: t.createdAt, updatedAt: t.updatedAt,
});

async function ticketsOf(buildingId: string) {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "TICKET#" },
      ScanIndexForward: false,
      Limit: 100,
    }),
  );
  return ((r.Items as TicketItem[]) || []).map(ticketOut);
}

async function getTicket(buildingId: string, id: string): Promise<TicketItem> {
  const r = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK_TICKET(id) } }));
  if (!r.Item) throw new NotFoundError("Ticket", id);
  return r.Item as TicketItem;
}

function who(event: AppSyncResolverEvent<any>) {
  const claims = (event.identity?.claims || {}) as Record<string, string>;
  return { name: claims.name || null, email: claims.email || null };
}

async function createSupportTicket(event: AppSyncResolverEvent<{ input: { buildingId: string; subject: string; body: string; category?: string } }>) {
  const { buildingId } = event.arguments.input;
  const subject = text(event.arguments.input.subject, 140);
  const body = (event.arguments.input.body || "").trim().slice(0, 4000);
  const category = (TICKET_CATEGORY as readonly string[]).includes(event.arguments.input.category || "") ? event.arguments.input.category! : "OTHER";
  if (subject.length < 4) throw new ValidationError("Escribe un título de al menos 4 letras.");
  if (body.length < 10) throw new ValidationError("Cuéntanos un poco más (al menos 10 letras).");
  const b = await getBuilding(buildingId);
  const at = new Date().toISOString();
  const id = `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
  const me = who(event);
  const item: TicketItem = {
    PK: PK.building(buildingId), SK: SK_TICKET(id), id, buildingId, buildingName: b.name,
    subject, body, category, status: "OPEN", createdBy: caller(event).sub, createdByName: me.name, createdByEmail: me.email,
    replies: [], createdAt: at, updatedAt: at, gsi1pk: "SUPPORT#OPEN", gsi1sk: at,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: { ...item, entityType: "SUPPORT_TICKET" } }));
  console.log(JSON.stringify({ event: "support_ticket", buildingId, id, category }));
  return ticketOut(item);
}

async function listSupportTickets(event: AppSyncResolverEvent<{ buildingId: string }>) {
  return ticketsOf(event.arguments.buildingId);
}

async function listAllSupportTickets(event: AppSyncResolverEvent<{ status?: string }>) {
  const statuses = event.arguments.status ? [event.arguments.status] : ["OPEN", "IN_REVIEW"];
  if (statuses.some((s) => !(TICKET_STATUS as readonly string[]).includes(s))) throw new ValidationError("Estado no válido.");
  const out: TicketItem[] = [];
  for (const s of statuses) {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI1,
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": `SUPPORT#${s}` },
        ScanIndexForward: false,
        Limit: 200,
      }),
    );
    out.push(...((r.Items as TicketItem[]) || []));
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(ticketOut);
}

async function replySupportTicket(event: AppSyncResolverEvent<{ input: { buildingId: string; id: string; text: string } }>) {
  const { buildingId, id } = event.arguments.input;
  const body = (event.arguments.input.text || "").trim().slice(0, 4000);
  if (body.length < 2) throw new ValidationError("Escribe tu respuesta.");
  const t = await getTicket(buildingId, id);
  const c = caller(event);
  const reply = { by: c.sub, name: c.isSuperAdmin ? "UrbantIA" : who(event).name, staff: c.isSuperAdmin, text: body, at: new Date().toISOString() };
  // An administrator writing back on a resolved ticket reopens it.
  const status: TicketStatus = !c.isSuperAdmin && t.status === "RESOLVED" ? "OPEN" : t.status;
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK_TICKET(id) },
      UpdateExpression: "SET replies = list_append(if_not_exists(replies, :e), :r), updatedAt = :u, #s = :s, gsi1pk = :g",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":e": [], ":r": [reply], ":u": reply.at, ":s": status, ":g": `SUPPORT#${status}` },
      ReturnValues: "ALL_NEW",
    }),
  );
  return ticketOut(r.Attributes as TicketItem);
}

async function setSupportTicketStatus(event: AppSyncResolverEvent<{ input: { buildingId: string; id: string; status: string } }>) {
  const { buildingId, id, status } = event.arguments.input;
  if (!(TICKET_STATUS as readonly string[]).includes(status)) throw new ValidationError("Estado no válido.");
  await getTicket(buildingId, id);
  const r = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK_TICKET(id) },
      UpdateExpression: "SET #s = :s, gsi1pk = :g, updatedAt = :u",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":s": status, ":g": `SUPPORT#${status}`, ":u": new Date().toISOString() },
      ReturnValues: "ALL_NEW",
    }),
  );
  return ticketOut(r.Attributes as TicketItem);
}

// ─── Errors reported by the app and the panel ───────────────────────────────

const CLIENT_DAILY_LIMIT = 50;

async function reportClientError(
  event: AppSyncResolverEvent<{ input: { source: string; where: string; message: string; code?: string; detail?: string; appVersion?: string; platform?: string; buildingId?: string } }>,
) {
  const i = event.arguments.input;
  const c = caller(event);
  const source: ErrorSource = i.source === "panel" ? "panel" : "app";
  // Residents and guards: their own building. Admins: the one they name, if they manage it.
  let buildingId: string | null = c.buildingId || null;
  if (!buildingId && i.buildingId && (await canAdmin(c, i.buildingId))) buildingId = i.buildingId;
  // At most 50 reports per person per day, so a crash loop cannot flood the log.
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: `ERRQ#${c.sub}`, SK: monthKey() + new Date().toISOString().slice(7, 10) },
        UpdateExpression: "ADD #n :one SET #t = :ttl",
        ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
        ExpressionAttributeNames: { "#n": "count", "#t": "ttl" },
        ExpressionAttributeValues: { ":one": 1, ":max": CLIENT_DAILY_LIMIT, ":ttl": Math.floor(Date.now() / 1000) + 2 * 86400 },
      }),
    );
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return true;
    throw e;
  }
  await logError({
    buildingId,
    source,
    where: text(i.where, 120) || "?",
    code: text(i.code, 60) || null,
    message: (i.message || "").slice(0, 500) || "Sin mensaje",
    role: c.isSuperAdmin ? "superadmin" : c.isAdmin ? "admin" : c.isGuard ? "guard" : c.isResident ? "resident" : null,
    userId: c.sub,
    appVersion: text(i.appVersion, 30) || null,
    platform: text(i.platform, 30) || null,
    detail: (i.detail || "").slice(0, 2000) || null,
  });
  return true;
}

// ─── Entry ──────────────────────────────────────────────────────────────────

export const handler = withErrorLog("console", async (event: AppSyncResolverEvent<any>) => {
  await authorize(event, POLICY);
  switch (event.info.fieldName) {
    case "consoleOverview": return consoleOverview(event);
    case "consoleTenant": return consoleTenant(event);
    case "listTenantErrors": return listTenantErrors(event);
    case "consoleAwsBill": return consoleAwsBill(event);
    case "setTenantInfo": return setTenantInfo(event);
    case "createSupportTicket": return createSupportTicket(event);
    case "listSupportTickets": return listSupportTickets(event);
    case "listAllSupportTickets": return listAllSupportTickets(event);
    case "replySupportTicket": return replySupportTicket(event);
    case "setSupportTicketStatus": return setSupportTicketStatus(event);
    case "reportClientError": return reportClientError(event);
    default: throw new ValidationError(`Operación desconocida: ${event.info.fieldName}`);
  }
});

