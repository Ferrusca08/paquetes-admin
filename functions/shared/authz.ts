/**
 * Tenant isolation — the single gate every resolver goes through.
 *
 * Who belongs to which building:
 *   - residents and guards: custom:buildingId (+ custom:residentId) on their
 *     Cognito user. Only the backend can write those attributes (the app client
 *     has no write access to them).
 *   - admins: one membership item per building they manage,
 *       PK BLDG#<buildingId>  SK ADMIN#<sub>   (gsi1pk ADMINUSER#<sub>)
 *     An admin with no membership sees nothing.
 *   - superadmins (UrbantIA staff): every building.
 *
 * Every resolver declares a Policy: one rule per GraphQL field. A field with no
 * rule is rejected (deny by default), so a new operation cannot ship without an
 * explicit decision about who may call it.
 */
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "./dynamo-client.js";
import { TABLE_NAME, PK, GSI_NAMES } from "./constants.js";
import type { AppSyncResolverEvent } from "./types.js";
import { UnauthorizedError } from "./errors.js";
import { requireModule, requireActive, type ModuleKey } from "./modules.js";

export const GROUP = {
  superadmin: "superadmins",
  admin: "admins",
  guard: "guardias",
  resident: "residentes",
} as const;

export const ADMIN_SK = (sub: string) => `ADMIN#${sub}`;
export const ADMIN_SK_PREFIX = "ADMIN#";
export const ADMIN_GSI1PK = (sub: string) => `ADMINUSER#${sub}`;

export interface Caller {
  sub: string;
  groups: string[];
  /** From the token: set for residents and guards only. */
  buildingId?: string;
  residentId?: string;
  isSuperAdmin: boolean;
  isAdmin: boolean;
  isGuard: boolean;
  isResident: boolean;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

export function caller(event: AppSyncResolverEvent<any>): Caller {
  const id = (event.identity || {}) as { sub?: string; groups?: string[]; claims?: Record<string, unknown> };
  const claims = id.claims || {};
  let groups: string[] = [];
  if (Array.isArray(id.groups)) groups = id.groups;
  else if (Array.isArray(claims["cognito:groups"])) groups = claims["cognito:groups"] as string[];
  else if (typeof claims["cognito:groups"] === "string") groups = (claims["cognito:groups"] as string).split(",");
  return {
    sub: str(id.sub) || str(claims.sub) || "",
    groups,
    buildingId: str(claims["custom:buildingId"]),
    residentId: str(claims["custom:residentId"]),
    isSuperAdmin: groups.includes(GROUP.superadmin),
    isAdmin: groups.includes(GROUP.admin),
    isGuard: groups.includes(GROUP.guard),
    isResident: groups.includes(GROUP.resident),
  };
}

// ─── Admin memberships (cached briefly per Lambda container) ────────────────

const TTL_MS = 60_000;
const memberCache = new Map<string, { ok: boolean; at: number }>();

export async function isBuildingAdmin(sub: string, buildingId: string): Promise<boolean> {
  if (!sub || !buildingId) return false;
  const key = `${sub}|${buildingId}`;
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.ok;
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: ADMIN_SK(sub) } }),
  );
  const ok = !!r.Item;
  memberCache.set(key, { ok, at: Date.now() });
  return ok;
}

/** Buildings an admin manages (empty for anyone else). */
export async function adminBuildingIds(sub: string): Promise<string[]> {
  if (!sub) return [];
  const out: string[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI1,
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": ADMIN_GSI1PK(sub) },
        ExclusiveStartKey: start,
      }),
    );
    for (const it of r.Items || []) if (typeof it.buildingId === "string") out.push(it.buildingId);
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

/** Test hook: forget cached memberships. */
export function clearMembershipCache() {
  memberCache.clear();
}

// ─── Building-scoped checks (usable inside handlers for resource lookups) ───

export async function canAdmin(c: Caller, buildingId: string): Promise<boolean> {
  if (!buildingId) return false;
  if (c.isSuperAdmin) return true;
  return c.isAdmin && (await isBuildingAdmin(c.sub, buildingId));
}

export async function canStaff(c: Caller, buildingId: string): Promise<boolean> {
  if (!buildingId) return false;
  if (c.isGuard && c.buildingId === buildingId) return true;
  return canAdmin(c, buildingId);
}

export async function canMember(c: Caller, buildingId: string): Promise<boolean> {
  if (!buildingId) return false;
  if (c.isResident && c.buildingId === buildingId && !!c.residentId) return true;
  return canStaff(c, buildingId);
}

export async function requireAdminOf(event: AppSyncResolverEvent<any>, buildingId: string): Promise<Caller> {
  const c = caller(event);
  if (!(await canAdmin(c, buildingId))) throw new UnauthorizedError("No administras este edificio.");
  return c;
}

/** Guard of that building, or an admin of it. */
export async function requireStaffOf(event: AppSyncResolverEvent<any>, buildingId: string): Promise<Caller> {
  const c = caller(event);
  if (!(await canStaff(c, buildingId))) throw new UnauthorizedError("No tienes acceso a este edificio.");
  return c;
}

export async function requireMemberOf(event: AppSyncResolverEvent<any>, buildingId: string): Promise<Caller> {
  const c = caller(event);
  if (!(await canMember(c, buildingId))) throw new UnauthorizedError("No tienes acceso a este edificio.");
  return c;
}

/** A resident linked to a unit. Identity always comes from the token. */
export function requireResidentCaller(event: AppSyncResolverEvent<any>): Caller & { buildingId: string; residentId: string } {
  const c = caller(event);
  if (!c.isResident || !c.buildingId || !c.residentId) {
    throw new UnauthorizedError("Requiere una cuenta de residente vinculada a un departamento.");
  }
  return c as Caller & { buildingId: string; residentId: string };
}

export function requireSuperAdmin(event: AppSyncResolverEvent<any>): Caller {
  const c = caller(event);
  if (!c.isSuperAdmin) throw new UnauthorizedError("Operación reservada a UrbantIA.");
  return c;
}

// ─── Field policies ─────────────────────────────────────────────────────────

/**
 * public        — API key pages (visit badge, pickup slip): token-protected.
 * authenticated — any signed-in user; the handler scopes the data itself
 *                 (own profile, own building list, resource looked up by token).
 * resident      — a resident linked to a unit; a buildingId argument must be theirs.
 * member        — resident, guard or admin of the argument's building.
 * staff         — guard or admin of the argument's building.
 * admin         — admin of the argument's building.
 * superadmin    — UrbantIA staff only.
 */
export type Rule = "public" | "authenticated" | "resident" | "member" | "staff" | "admin" | "superadmin";

export type FieldPolicy =
  | Rule
  | {
      rule: Rule;
      /** Where the building comes from when it is not buildingId / input.buildingId. */
      building?: (args: any, c: Caller) => string | undefined;
      /** The contracted module this operation belongs to (see shared/modules.ts). */
      module?: ModuleKey;
      /** Still allowed while UrbantIA has the building suspended (support, error reports). */
      whenSuspended?: boolean;
    };
export type Policy = Record<string, FieldPolicy>;

/** Tag every field of a policy with the module it belongs to. */
export function inModule(m: ModuleKey, policy: Policy): Policy {
  const out: Policy = {};
  for (const [k, v] of Object.entries(policy)) out[k] = typeof v === "string" ? { rule: v, module: m } : { ...v, module: m };
  return out;
}
/** buildingId or input.buildingId — the convention across the schema. */
export function argBuilding(args: any): string | undefined {
  return str(args?.buildingId) || str(args?.input?.buildingId);
}

export async function authorize(event: AppSyncResolverEvent<any>, policy: Policy): Promise<Caller> {
  const field = event.info?.fieldName;
  const p = policy[field];
  if (!p) throw new UnauthorizedError(`Operación sin política de acceso: ${field}`);
  const c = await checkAccess(event, p);
  const m = typeof p === "string" ? undefined : p.module;
  const rule = typeof p === "string" ? p : p.rule;
  // Suspension and contracted modules. UrbantIA staff skip both (support); public pages are token-scoped.
  if (!c.isSuperAdmin && rule !== "public") {
    const b = (typeof p !== "string" && p.building ? p.building(event.arguments, c) : argBuilding(event.arguments)) || c.buildingId;
    if (!(typeof p !== "string" && p.whenSuspended)) await requireActive(b);
    if (m) await requireModule(b, m);
  }
  return c;
}

async function checkAccess(event: AppSyncResolverEvent<any>, p: FieldPolicy): Promise<Caller> {
  const rule = typeof p === "string" ? p : p.rule;
  const c = caller(event);
  if (rule === "public") return c;
  if (!c.sub) throw new UnauthorizedError("Inicia sesión para continuar.");
  if (rule === "authenticated") return c;
  if (rule === "superadmin") {
    if (!c.isSuperAdmin) throw new UnauthorizedError("Operación reservada a UrbantIA.");
    return c;
  }

  const b = typeof p !== "string" && p.building ? p.building(event.arguments, c) : argBuilding(event.arguments);

  if (rule === "resident") {
    requireResidentCaller(event);
    if (b && b !== c.buildingId) throw new UnauthorizedError("No tienes acceso a este edificio.");
    return c;
  }

  if (!b) {
    // A building-scoped operation without a building: only UrbantIA staff.
    if (c.isSuperAdmin) return c;
    throw new UnauthorizedError("Falta el edificio.");
  }
  const ok =
    rule === "admin" ? await canAdmin(c, b) : rule === "staff" ? await canStaff(c, b) : await canMember(c, b);
  if (!ok) throw new UnauthorizedError("No tienes acceso a este edificio.");
  return c;
}

/** Suspension + module gate for handlers outside a Policy (UrbantIA staff skip it, like authorize). */
export async function requireModuleOf(event: AppSyncResolverEvent<any>, buildingId: string | undefined, m: ModuleKey) {
  if (caller(event).isSuperAdmin) return;
  await requireActive(buildingId);
  await requireModule(buildingId, m);
}
