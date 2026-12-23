/**
 * Failures per building, for the UrbantIA console.
 *
 *   PK BLDG#<buildingId> (or PLATFORM when no building is known)
 *   SK ERR#<ISO time>#<random>
 *
 * Kept 90 days (ttl). Only unexpected failures are recorded: validation,
 * permission and "not contracted" answers are normal behaviour, not faults.
 */
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { docClient } from "./dynamo-client.js";
import { TABLE_NAME, PK } from "./constants.js";
import { AppError } from "./errors.js";
import { track, type UsageKey } from "./usage.js";
import type { AppSyncResolverEvent } from "./types.js";

export const PLATFORM_PK = "PLATFORM";
export const ERR_PREFIX = "ERR#";
const KEEP_DAYS = 90;

export type ErrorSource = "server" | "app" | "panel";

export interface ErrorEntry {
  buildingId?: string | null;
  source: ErrorSource;
  /** Function and operation (server) or screen (app/panel). */
  where: string;
  code?: string | null;
  message: string;
  role?: string | null;
  userId?: string | null;
  appVersion?: string | null;
  platform?: string | null;
  detail?: string | null;
}

const clip = (s: unknown, n: number) => (typeof s === "string" ? s.slice(0, n) : s == null ? null : String(s).slice(0, n));

export async function logError(e: ErrorEntry): Promise<void> {
  if (!TABLE_NAME) return;
  const at = new Date().toISOString();
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: e.buildingId ? PK.building(e.buildingId) : PLATFORM_PK,
          SK: `${ERR_PREFIX}${at}#${randomUUID().slice(0, 8)}`,
          entityType: "ERROR_LOG",
          buildingId: e.buildingId || null,
          source: e.source,
          where: clip(e.where, 120),
          code: clip(e.code, 60),
          message: clip(e.message, 500),
          role: clip(e.role, 20),
          userId: clip(e.userId, 64),
          appVersion: clip(e.appVersion, 30),
          platform: clip(e.platform, 30),
          detail: clip(e.detail, 2000),
          createdAt: at,
          ttl: Math.floor(Date.now() / 1000) + KEEP_DAYS * 86400,
        },
      }),
    );
  } catch (err) {
    console.error("[errlog] could not store error", err);
  }
  await track(e.buildingId, e.source === "server" ? { errors: 1 } : { clientErrors: 1 });
}

/** A failure worth showing: anything that is not an expected 4xx answer. */
export function isFault(err: unknown): boolean {
  if (err instanceof AppError) return err.statusCode >= 500;
  return true;
}

function roleOf(groups: string[]): string | null {
  if (groups.includes("superadmins")) return "superadmin";
  if (groups.includes("admins")) return "admin";
  if (groups.includes("guardias")) return "guard";
  if (groups.includes("residentes")) return "resident";
  return null;
}

/** Building of a resolver call: its arguments, then the result, then the caller's token. */
function buildingOf(event: AppSyncResolverEvent<any>, result?: any): string | null {
  const a = (event?.arguments || {}) as any;
  const claims = ((event?.identity || {}) as any).claims || {};
  const b = a.buildingId || a.input?.buildingId || result?.buildingId || claims["custom:buildingId"];
  return typeof b === "string" && b ? b : null;
}

/**
 * Wraps an AppSync resolver: unexpected failures are stored against the
 * building in the arguments (or the caller's own building) and re-thrown,
 * so the client sees exactly what it saw before.
 *
 * `tracked` counts successful calls of some operations in the building's
 * monthly usage (e.g. { createReservation: "reservations" }).
 */
export function withErrorLog<E extends AppSyncResolverEvent<any>, R>(
  fn: string,
  handler: (event: E) => Promise<R>,
  tracked: Partial<Record<string, UsageKey>> = {},
) {
  return async (event: E): Promise<R> => {
    try {
      const result = await handler(event);
      const key = tracked[event?.info?.fieldName];
      if (key) await track(buildingOf(event, result), { [key]: 1 });
      return result;
    } catch (err: any) {
      if (isFault(err)) {
        const id = (event?.identity || {}) as any;
        const claims = id.claims || {};
        const groups: string[] = Array.isArray(id.groups)
          ? id.groups
          : Array.isArray(claims["cognito:groups"])
            ? claims["cognito:groups"]
            : [];
        await logError({
          buildingId: buildingOf(event),
          source: "server",
          where: `${fn}.${event?.info?.fieldName || "?"}`,
          code: err?.code || err?.name || "Error",
          message: err?.message || String(err),
          role: roleOf(groups),
          userId: id.sub || claims.sub || null,
          detail: typeof err?.stack === "string" ? err.stack.split("\n").slice(0, 6).join("\n") : null,
        });
      }
      throw err;
    }
  };
}
