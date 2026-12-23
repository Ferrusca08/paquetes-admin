/**
 * What each building has contracted (its plan) and the gate that enforces it.
 *
 * Stored on the building META item as `plan`. A building with no plan (every
 * building created before plans existed) has every module, so turning this on
 * changes nothing for current customers.
 *
 * Always included, whatever the plan: buildings, towers, units, residents,
 * guards, administrators, documents and building operations (shifts, services,
 * maintenance).
 */
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "./dynamo-client.js";
import { TABLE_NAME, PK, SK } from "./constants.js";
import { AppError } from "./errors.js";

export const MODULES = [
  "PACKAGES", // caseta registers packages, residents get notified and pick up
  "VISITS", // QR passes, staff passes, visitor check-in/out
  "AMENITIES", // amenities and reservations
  "COMMUNITY", // announcements and resident reports
  "ASSEMBLIES", // assemblies, attendance, voting, unit ownership
  "FINANCE", // fees, charges, payments, receipts, statements
  "ASSISTANT", // AI assistant for residents (+ its FAQ and gaps)
  "ADMIN_ASSISTANT", // AI assistant for administrators
] as const;
export type ModuleKey = (typeof MODULES)[number];

export const MODULE_LABEL: Record<ModuleKey, string> = {
  PACKAGES: "Paquetes",
  VISITS: "Visitas",
  AMENITIES: "Amenidades",
  COMMUNITY: "Comunicados y reportes",
  ASSEMBLIES: "Asambleas",
  FINANCE: "Finanzas",
  ASSISTANT: "Asistente IA para residentes",
  ADMIN_ASSISTANT: "Asistente IA para administración",
};

export interface BuildingPlan {
  modules: ModuleKey[];
  /** Contracted access points (casetas). Informational. */
  guardStations: number;
  /** Contracted administrator accounts; null = no limit. */
  adminSeats: number | null;
}

export const FULL_PLAN: BuildingPlan = { modules: [...MODULES], guardStations: 1, adminSeats: null };

export const isModule = (m: unknown): m is ModuleKey => typeof m === "string" && (MODULES as readonly string[]).includes(m);

/** Normalize whatever is stored (or nothing) into a plan. */
export function planOf(item: { plan?: Partial<BuildingPlan> | null } | undefined | null): BuildingPlan {
  const p = item?.plan;
  if (!p || !Array.isArray(p.modules)) return { ...FULL_PLAN, modules: [...FULL_PLAN.modules] };
  return {
    modules: MODULES.filter((m) => p.modules!.includes(m)),
    guardStations: typeof p.guardStations === "number" && p.guardStations > 0 ? p.guardStations : 1,
    adminSeats: typeof p.adminSeats === "number" && p.adminSeats > 0 ? p.adminSeats : null,
  };
}

export class ModuleDisabledError extends AppError {
  constructor(public readonly module: ModuleKey) {
    super(`Tu edificio no tiene contratado el módulo ${MODULE_LABEL[module]}.`, "MODULE_DISABLED", 403);
    this.name = "ModuleDisabledError";
  }
}

// ─── Cached lookup (plans change rarely; 60 s, like admin memberships) ──────

const TTL_MS = 60_000;
/** ACTIVE (default) or SUSPENDED by UrbantIA (e.g. unpaid): everyone but UrbantIA is refused. */
export type TenantStatus = "ACTIVE" | "SUSPENDED";
const cache = new Map<string, { plan: BuildingPlan; status: TenantStatus; at: number }>();

async function lookup(buildingId: string) {
  const hit = cache.get(buildingId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const r = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.meta },
      ProjectionExpression: "#p, #s",
      ExpressionAttributeNames: { "#p": "plan", "#s": "status" },
    }),
  );
  const v = {
    plan: planOf(r.Item as { plan?: BuildingPlan } | undefined),
    status: (r.Item?.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE") as TenantStatus,
    at: Date.now(),
  };
  cache.set(buildingId, v);
  return v;
}

export async function buildingPlan(buildingId: string): Promise<BuildingPlan> {
  return (await lookup(buildingId)).plan;
}

export async function buildingStatus(buildingId: string): Promise<TenantStatus> {
  return (await lookup(buildingId)).status;
}

export class TenantSuspendedError extends AppError {
  constructor() {
    super("El servicio de este condominio está suspendido. La administración puede escribir a UrbantIA para reactivarlo.", "TENANT_SUSPENDED", 403);
    this.name = "TenantSuspendedError";
  }
}

export async function requireActive(buildingId: string | undefined): Promise<void> {
  if (!buildingId) return;
  if ((await buildingStatus(buildingId)) === "SUSPENDED") throw new TenantSuspendedError();
}

export async function hasModule(buildingId: string, m: ModuleKey): Promise<boolean> {
  return (await buildingPlan(buildingId)).modules.includes(m);
}

export async function requireModule(buildingId: string | undefined, m: ModuleKey): Promise<void> {
  if (!buildingId) return;
  if (!(await hasModule(buildingId, m))) throw new ModuleDisabledError(m);
}

/** After a plan change in this container. */
export function forgetPlan(buildingId?: string) {
  if (buildingId) cache.delete(buildingId);
  else cache.clear();
}
