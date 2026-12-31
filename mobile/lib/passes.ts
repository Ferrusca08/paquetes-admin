/**
 * Visit passes on the phone: state rules (mirror of the server's passState),
 * schedule labels for household-staff passes, and the guard's offline cache.
 *
 * Offline validation: while online the guard's phone keeps a copy of every
 * pass usable today or tomorrow (listOfflinePasses). When the connection
 * drops, a scanned QR is checked against that copy with the same rules the
 * server uses, and the entry is queued (see offline.ts) to be replayed with
 * its real time. Passes created while the caseta was offline can't be known —
 * the guard falls back to the manual check-in.
 */
import { generateClient } from 'aws-amplify/api';
import { listOfflinePasses } from './graphql/operations';
import { cacheGet, cacheSet, isOnline } from './offline';

export type PassKind = 'INDIVIDUAL' | 'GROUP' | 'STAFF' | 'GUEST';
/** Tipo de visita: a guest who drops by, or someone who stays (enters and leaves freely). */
export const VISIT_TYPE_LABEL: Partial<Record<PassKind, string>> = { INDIVIDUAL: 'Invitado', GUEST: 'Huésped' };
/** `validUntil` of a pass with no end date (same value as the server). */
export const NO_END_DATE = '2099-12-31';
export type PassState = 'VALID' | 'NOT_YET' | 'EXPIRED' | 'USED_UP' | 'REVOKED' | 'OFF_SCHEDULE';

export type Pass = {
  id?: string;
  visitorName: string;
  residentName?: string | null;
  towerName?: string | null;
  unitNumber?: string | null;
  notes?: string | null;
  validFrom: string;
  validUntil: string;
  maxUses?: number | null;
  uses: number;
  state: PassState;
  passToken: string;
  createdByStaff?: string | null;
  kind?: PassKind | null;
  days?: number[] | null;
  startTime?: string | null;
  endTime?: string | null;
  status?: string | null;
};

export const DAY_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
/** Monday-first order for pickers. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
/** Staff may arrive a little early (same as the server). */
const EARLY_MIN = 15;

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

/** "Lun a vie · 08:00–16:00", "Lun, mié y vie · 09:00–13:00", "Todos los días · …" */
export function scheduleLabel(p: Pick<Pass, 'days' | 'startTime' | 'endTime'>): string {
  const days = WEEK_ORDER.filter((d) => p.days?.includes(d));
  if (!days.length) return '';
  let txt: string;
  if (days.length === 7) txt = 'Todos los días';
  else if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) txt = 'Lun a vie';
  else {
    const n = days.map((d) => DAY_SHORT[d].toLowerCase());
    txt = n.length > 1 ? `${n.slice(0, -1).join(', ')} y ${n[n.length - 1]}` : n[0];
    txt = txt.charAt(0).toUpperCase() + txt.slice(1);
  }
  return p.startTime && p.endTime ? `${txt} · ${p.startTime}–${p.endTime}` : txt;
}

/** Same rules as the server (phone clock = building timezone). */
export function localPassState(p: Pass, when: Date = new Date()): PassState {
  const today = ymd(when);
  if (p.status === 'REVOKED' || p.state === 'REVOKED') return 'REVOKED';
  if (p.maxUses != null && p.uses >= p.maxUses) return 'USED_UP';
  if (today > p.validUntil) return 'EXPIRED';
  if (today < p.validFrom) return 'NOT_YET';
  if (p.days?.length) {
    if (!p.days.includes(when.getDay())) return 'OFF_SCHEDULE';
    if (p.startTime && p.endTime) {
      const m = when.getHours() * 60 + when.getMinutes();
      if (m < minutes(p.startTime) - EARLY_MIN || m > minutes(p.endTime)) return 'OFF_SCHEDULE';
    }
  }
  return 'VALID';
}

export const KIND_LABEL: Record<PassKind, string> = {
  INDIVIDUAL: 'Invitado',
  GROUP: 'Evento',
  STAFF: 'Personal de servicio',
  GUEST: 'Huésped',
};

// ─── Guard offline cache ────────────────────────────────────────────────────

const client = generateClient();
const key = (buildingId: string) => `passes_${buildingId}`;
let mem: { buildingId: string; at: number; passes: Pass[] } | null = null;

/** Refresh the copy (call on focus and periodically while online). */
export async function refreshPassCache(buildingId: string): Promise<void> {
  if (!isOnline()) return;
  try {
    const r = (await client.graphql({ query: listOfflinePasses, variables: { buildingId } })) as {
      data: { listOfflinePasses: Pass[] };
    };
    mem = { buildingId, at: Date.now(), passes: r.data.listOfflinePasses };
    await cacheSet(key(buildingId), mem.passes);
  } catch {
    // keep the previous copy
  }
}

async function load(buildingId: string) {
  if (mem?.buildingId === buildingId) return mem;
  const c = await cacheGet<Pass[]>(key(buildingId));
  mem = { buildingId, at: c?.at ?? 0, passes: c?.data ?? [] };
  return mem;
}

/** The cached pass for a token, with its state evaluated now. */
export async function findCachedPass(buildingId: string, token: string): Promise<{ pass: Pass; cachedAt: number } | null> {
  const m = await load(buildingId);
  const p = m.passes.find((x) => x.passToken === token);
  if (!p) return null;
  return { pass: { ...p, state: localPassState(p) }, cachedAt: m.at };
}

/** Count an offline entry locally so a single-use pass can't be used twice. */
export async function markCachedUse(buildingId: string, token: string, n = 1) {
  const m = await load(buildingId);
  m.passes = m.passes.map((p) => (p.passToken === token ? { ...p, uses: p.uses + n } : p));
  await cacheSet(key(buildingId), m.passes);
}

/** Passes expected today from the cache (offline list in the visits screen). */
export async function cachedExpected(buildingId: string): Promise<Pass[]> {
  const m = await load(buildingId);
  const now = new Date();
  return m.passes
    .map((p) => ({ ...p, state: localPassState(p, now) }))
    .filter((p) => p.state === 'VALID' || (p.state === 'OFF_SCHEDULE' && !!p.days?.includes(now.getDay())))
    .sort((a, b) => a.visitorName.localeCompare(b.visitorName));
}
