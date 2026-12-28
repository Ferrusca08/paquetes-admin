/**
 * Guard offline mode.
 *
 * Gate booths often have poor signal. While offline the guard can still:
 *   - register packages (photo + data are kept on the phone),
 *   - hand packages over (always with a signature; flagged for the admin),
 *   - let visitors in: resident passes validated against a local copy
 *     (see passes.ts), event guests, and manual check-ins with a badge QR,
 * using a local copy of the residents and pending packages. Everything is
 * queued and sent automatically when the connection returns.
 *
 * Sync is idempotent: each queued registration carries its own id (clientId),
 * so retrying after a dropped connection never creates a duplicate.
 */
import { getOnDutyName } from './onDuty';
import { isFault } from './errors';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Directory, Paths } from 'expo-file-system';
import { generateClient } from 'aws-amplify/api';
import { getUploadUrl, registerPackage, confirmPickup, redeemVisitPass, checkInVisit, admitGroupPass, checkOutVisit } from './graphql/operations';
import { uploadToS3 } from './upload';

// ─── Types ──────────────────────────────────────────────────────────────────

type Base = {
  id: string;
  createdAt: string;
  attempts: number;
  /** Set when the server rejected it for good (won't retry). */
  failed?: string;
  /** Human summary for the pending list, e.g. "DHL · Torre A 101". */
  label: string;
  /** Guard on duty when it was recorded (shared caseta phone) — replayed as x-staff-name. */
  staffName?: string;
};

export type RegisterJob = Base & {
  kind: 'REGISTER';
  photoUri?: string;
  input: {
    buildingId: string;
    towerId: string;
    unitId: string;
    residentId: string;
    carrier?: string;
    trackingNumber?: string;
    receivedByName?: string;
    recipientName?: string;
    packageType?: string;
    packageDescription?: string;
  };
};

export type PickupJob = Base & {
  kind: 'PICKUP';
  input: {
    buildingId: string;
    packageId: string;
    signatureSvg: string;
    pickedUpByName: string;
  };
};

/** Visitor entered with a resident pass (validated offline). */
export type RedeemJob = Base & {
  kind: 'VISIT_REDEEM';
  input: { token: string; badgeToken: string };
};

/** Visitor checked in by hand (badge QR already shown). */
export type CheckInJob = Base & {
  kind: 'VISIT_CHECKIN';
  input: { buildingId: string; visitorName: string; towerId: string; unitId: string; residentId?: string; badgeToken: string };
};

/** Event guests admitted with a group pass. */
export type GroupJob = Base & {
  kind: 'GROUP_ADMIT';
  input: { token: string; guests: number; guestName?: string };
};

/** Visitor left (badge QR scanned at the exit). */
export type CheckOutJob = Base & {
  kind: 'VISIT_CHECKOUT';
  input: { token: string };
};

export type Job = RegisterJob | PickupJob | RedeemJob | CheckInJob | GroupJob | CheckOutJob;
type VisitJob = RedeemJob | CheckInJob | GroupJob | CheckOutJob;

// ─── State (module-level, shared by every screen) ───────────────────────────

const QUEUE_KEY = 'pt_offline_queue_v1';
const client = generateClient();

let queue: Job[] = [];
let loaded = false;
let online = true;
let syncing = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    queue = JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) || '[]');
  } catch {
    queue = [];
  }
  notify();
}

async function persist() {
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  notify();
}

export function uuid(): string {
  // RFC 4122 v4 (idempotency key, not a secret).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ─── Photos: keep them in permanent storage until synced ────────────────────

function photoDir() {
  const d = new Directory(Paths.document, 'offline-photos');
  if (!d.exists) d.create({ intermediates: true, idempotent: true });
  return d;
}

function keepPhoto(uri: string, id: string): string {
  try {
    const dest = new File(photoDir(), `${id}.jpg`);
    if (dest.exists) dest.delete();
    new File(uri).copy(dest);
    return dest.uri;
  } catch {
    return uri; // fall back to the camera's temp file
  }
}

function dropPhoto(uri?: string) {
  if (!uri) return;
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    // ignore
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/** `id`: pass the one already used online, if the connection dropped halfway (avoids duplicates). */
export async function enqueueRegister(job: Omit<RegisterJob, 'kind' | 'id' | 'createdAt' | 'attempts'> & { id?: string }) {
  await load();
  const id = job.id ?? uuid();
  queue.push({
    staffName: getOnDutyName(),
    ...job,
    kind: 'REGISTER',
    id,
    createdAt: new Date().toISOString(),
    attempts: 0,
    photoUri: job.photoUri ? keepPhoto(job.photoUri, id) : undefined,
  });
  await persist();
  syncNow();
}

export async function enqueuePickup(job: Omit<PickupJob, 'kind' | 'id' | 'createdAt' | 'attempts'>) {
  await load();
  queue.push({ staffName: getOnDutyName(), ...job, kind: 'PICKUP', id: uuid(), createdAt: new Date().toISOString(), attempts: 0 });
  await persist();
  syncNow();
}

/**
 * Queue a visitor entry. Its id is the server-side idempotency key (and the
 * visit id), so a retry after a dropped connection never counts twice.
 */
type NewJob<T> = T extends unknown ? Omit<T, 'id' | 'createdAt' | 'attempts'> : never;

export async function enqueueVisit(job: NewJob<VisitJob>, id: string = uuid()) {
  await load();
  queue.push({ staffName: getOnDutyName(), ...job, id, createdAt: new Date().toISOString(), attempts: 0 } as Job);
  await persist();
  syncNow();
}

/** Remove a job the server rejected (after the guard has seen why). */
export async function discardJob(id: string) {
  const j = queue.find((x) => x.id === id);
  if (j?.kind === 'REGISTER') dropPhoto(j.photoUri);
  queue = queue.filter((x) => x.id !== id);
  await persist();
}

/** Package ids already handed over offline (hide them from local search). */
export function queuedPickupIds(): Set<string> {
  return new Set(queue.filter((j): j is PickupJob => j.kind === 'PICKUP').map((j) => j.input.packageId));
}

export function isOnline() {
  return online;
}

const isNetworkError = (e: any) => {
  const msg = String(e?.errors?.[0]?.message ?? e?.message ?? e ?? '');
  return !e?.errors?.length || /network|fetch|timeout|connection|offline/i.test(msg);
};

async function runJob(j: Job) {
  // Attribute to whoever was on duty when it happened, not whoever is on duty now.
  const staff: Record<string, string> = j.staffName ? { 'x-staff-name': encodeURIComponent(j.staffName) } : {};
  if (j.kind === 'REGISTER') {
    let labelPhotoKey: string | undefined;
    if (j.photoUri && new File(j.photoUri).exists) {
      const u = (await client.graphql({
        query: getUploadUrl,
        variables: { input: { buildingId: j.input.buildingId, fileExtension: 'jpg', purpose: 'label' } },
      })) as { data: { getUploadUrl: { uploadUrl: string; key: string } } };
      try {
        await uploadToS3(u.data.getUploadUrl.uploadUrl, j.photoUri);
      } catch {
        throw new Error('network: photo upload failed');
      }
      labelPhotoKey = u.data.getUploadUrl.key;
    }
    await client.graphql({
      query: registerPackage,
      variables: { input: { ...j.input, labelPhotoKey, clientId: j.id, receivedAt: j.createdAt } },
    }, staff);
    dropPhoto(j.photoUri);
  } else if (j.kind === 'PICKUP') {
    await client.graphql({
      query: confirmPickup,
      variables: { input: { ...j.input, offline: true, deliveredAt: j.createdAt } },
    }, staff);
  } else if (j.kind === 'VISIT_REDEEM') {
    await client.graphql({
      query: redeemVisitPass,
      variables: { token: j.input.token, badgeToken: j.input.badgeToken, clientId: j.id, at: j.createdAt },
    }, staff);
  } else if (j.kind === 'VISIT_CHECKIN') {
    await client.graphql({
      query: checkInVisit,
      variables: { input: { ...j.input, clientId: j.id, at: j.createdAt } },
    }, staff);
  } else if (j.kind === 'VISIT_CHECKOUT') {
    try {
      await client.graphql({ query: checkOutVisit, variables: { token: j.input.token, at: j.createdAt } }, staff);
    } catch (e: any) {
      // Already checked out (e.g. by another guard): nothing left to do.
      if (/already|ya fue|ENDED|finaliz/i.test(String(e?.errors?.[0]?.message ?? ''))) return;
      throw e;
    }
  } else if (j.kind === 'GROUP_ADMIT') {
    await client.graphql({
      query: admitGroupPass,
      variables: { ...j.input, clientId: j.id, at: j.createdAt },
    }, staff);
  }
}

/** Send everything pending (one at a time, in order). Safe to call often. */
export async function syncNow() {
  await load();
  if (syncing || !online) return;
  const todo = queue.filter((j) => !j.failed);
  if (!todo.length) return;
  syncing = true;
  notify();
  try {
    for (const j of todo) {
      try {
        await runJob(j);
        queue = queue.filter((x) => x.id !== j.id);
      } catch (e: any) {
        j.attempts += 1;
        if (isNetworkError(e)) break; // still offline: stop, retry later
        // The server itself failed (not a rejection): try again later, a few times.
        if (isFault(e) && j.attempts < 5) { await persist(); continue; }
        j.failed = String(e?.errors?.[0]?.message ?? e?.message ?? 'Error').replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ])/, '');
      }
      await persist();
    }
  } finally {
    syncing = false;
    notify();
  }
}

/** Call once (guard layout): watches connectivity and retries periodically. */
export function startOfflineSync() {
  load();
  const unsubNet = NetInfo.addEventListener((s) => {
    const next = !!s.isConnected && s.isInternetReachable !== false;
    if (next !== online) {
      online = next;
      notify();
      if (online) syncNow();
    }
  });
  const sub = AppState.addEventListener('change', (st) => st === 'active' && syncNow());
  const timer = setInterval(syncNow, 30_000);
  return () => {
    unsubNet();
    sub.remove();
    clearInterval(timer);
  };
}

export function useOffline() {
  const [, force] = useState(0);
  useEffect(() => {
    load();
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return {
    online,
    syncing,
    jobs: queue,
    pending: queue.filter((j) => !j.failed).length,
    failed: queue.filter((j) => j.failed).length,
  };
}

// ─── Local cache (residents, pending packages, guard names) ─────────────────

export async function cacheSet(key: string, data: unknown) {
  try {
    await AsyncStorage.setItem(`pt_cache_${key}`, JSON.stringify({ at: Date.now(), data }));
  } catch {
    // storage full: cache is best-effort
  }
}

export async function cacheGet<T>(key: string): Promise<{ at: number; data: T } | null> {
  try {
    const v = await AsyncStorage.getItem(`pt_cache_${key}`);
    return v ? JSON.parse(v) : null;
  } catch {
    return null;
  }
}

/** "hace 5 min" for cache age labels. */
export function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'hace un momento';
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `hace ${h} h` : `hace ${Math.round(h / 24)} d`;
}
