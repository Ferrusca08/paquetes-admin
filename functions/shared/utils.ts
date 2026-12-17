/**
 * UrbantIA — Utility Functions
 */
import { randomInt } from "node:crypto";

/**
 * Generate a cryptographically random 6-digit pickup code.
 * Range: 100000–999999 (always 6 digits).
 */
export function generatePickupCode(): string {
  return randomInt(100_000, 1_000_000).toString();
}

/**
 * Generate a UUID v4-style ID using crypto.
 */
export function generateId(): string {
  return crypto.randomUUID();
}

/**
 * Get the current ISO 8601 timestamp.
 */
export function now(): string {
  return new Date().toISOString();
}

/**
 * Calculate TTL epoch timestamp (seconds) for DynamoDB TTL attribute.
 */
export function ttlEpoch(daysFromNow: number): number {
  return Math.floor(Date.now() / 1000) + daysFromNow * 86400;
}

/**
 * Normalize a name for search:
 * - lowercase
 * - remove diacritics (accents)
 * - trim extra whitespace
 */
/**
 * Generate a unique 10-digit SPEI reference for a unit.
 * Deterministic: same buildingId+unitId always gives the same reference.
 */
export function generateSpeiReference(buildingId: string, unitId: string): string {
  let hash = 0;
  const str = `${buildingId}:${unitId}`;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  const num = Math.abs(hash) % 9_000_000_000 + 1_000_000_000;
  return num.toString();
}

/**
 * Get current period as YYYY-MM.
 */
export function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function normalizeName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Human name of whoever performed an action.
 *
 * Guards may share one phone and one Cognito account: the app sends the guard
 * on duty in the `x-staff-name` header (URI-encoded, so accents survive). For
 * everyone else — or when the header is missing — fall back to the token name.
 */
export function actorName(event: {
  identity?: unknown;
  request?: { headers?: Record<string, string | undefined> } | null;
}): string {
  const raw = event.request?.headers?.["x-staff-name"];
  if (raw) {
    try {
      const n = decodeURIComponent(raw).replace(/\s+/g, " ").trim().slice(0, 80);
      if (n) return n;
    } catch {
      // malformed encoding → ignore the header
    }
  }
  const id = (event.identity || {}) as { claims?: Record<string, unknown>; username?: string };
  const c = id.claims || {};
  return String(c.name || c.email || id.username || "staff").slice(0, 80);
}
