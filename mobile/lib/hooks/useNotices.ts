/**
 * Neighbours the caseta still has to tell about a package (they don't use the
 * app) and packages with 15+ days waiting. Shared by the Entregar screen, which
 * lists them, and the tab bar, which shows how many there are.
 */
import { useSyncExternalStore } from 'react';
import { generateClient } from 'aws-amplify/api';
import { listForgottenPackages, listPackagesToNotice } from '../graphql/operations';
import { isOnline } from '../offline';

type Notice = {
  package: { id: string; unitId: string; residentName: string; towerName?: string | null; unitNumber?: string | null; carrier?: string | null };
  residentPhone?: string | null;
  daysWaiting: number;
  reminder: boolean;
};
export type LongWait = {
  package: { id: string; residentName: string; recipientName?: string | null; towerName?: string | null; unitNumber?: string | null; carrier?: string | null; trackingNumber?: string | null };
  daysWaiting: number;
  stage: 'RECORDATORIO' | 'ADMINISTRACION';
  reminderCount: number;
  residentPhone?: string | null;
  residentHasApp: boolean;
};
export type NoticeGroup = { unitId: string; label: string; name: string; phone?: string | null; ids: string[]; carriers: string[]; days: number; reminder: boolean };
type State = { buildingId: string | null; notices: NoticeGroup[]; longWait: LongWait[] };

const client = generateClient();
let state: State = { buildingId: null, notices: [], longWait: [] };
const listeners = new Set<() => void>();
const set = (s: State) => { state = s; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** One row per unit: the guard calls once for all its packages. */
function group(items: Notice[]): NoticeGroup[] {
  const groups = new Map<string, NoticeGroup>();
  for (const x of items) {
    const p = x.package;
    const g = groups.get(p.unitId) ?? {
      unitId: p.unitId,
      label: [p.towerName, p.unitNumber].filter(Boolean).join(' · '),
      name: p.residentName,
      phone: x.residentPhone,
      ids: [],
      carriers: [],
      days: 0,
      reminder: false,
    };
    g.ids.push(p.id);
    g.carriers.push(p.carrier || 'Paquete');
    g.days = Math.max(g.days, x.daysWaiting);
    g.reminder = g.reminder || x.reminder;
    groups.set(p.unitId, g);
  }
  return [...groups.values()].sort((a, b) => b.days - a.days);
}

export async function refreshNotices(buildingId: string) {
  // Never show another building's list (admins switch between them).
  if (state.buildingId !== buildingId) set({ buildingId, notices: [], longWait: [] });
  if (!isOnline()) return;
  const [n, l] = await Promise.allSettled([
    client.graphql({ query: listPackagesToNotice, variables: { buildingId } }) as Promise<any>,
    client.graphql({ query: listForgottenPackages, variables: { buildingId } }) as Promise<any>,
  ]);
  if (state.buildingId !== buildingId) return;
  // What failed keeps its last list: an empty one would say there is nobody to tell.
  set({
    buildingId,
    notices: n.status === 'fulfilled' ? group(n.value.data.listPackagesToNotice) : state.notices,
    // Only 15+ days; before that the resident gets the reminders.
    longWait: l.status === 'fulfilled' ? (l.value.data.listForgottenPackages as LongWait[]).filter((x) => x.stage !== 'RECORDATORIO') : state.longWait,
  });
}

export function removeNotice(unitId: string) {
  set({ ...state, notices: state.notices.filter((x) => x.unitId !== unitId) });
}

export const useNotices = () => useSyncExternalStore(subscribe, () => state, () => state);
