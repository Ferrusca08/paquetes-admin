/**
 * Guard on duty — for a caseta phone shared by several guards under ONE account.
 *
 * The person currently using the phone is picked at shift start and kept on the
 * device. Every API request carries it in the `x-staff-name` header (see
 * lib/amplify.ts), so the backend records who received, delivered, noticed or
 * let a visitor in — even though the Cognito user is the same for everybody.
 */
import { useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'pt_onDuty';
/** Ask again after this long (a shift is ≤ 12 h; covers a forgotten handover). */
export const ON_DUTY_MAX_MS = 12 * 60 * 60 * 1000;

export type OnDuty = { name: string; since: string; buildingId?: string };

let state: OnDuty | null = null;
let loaded = false;
let pickerRequested = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

const loading = AsyncStorage.getItem(KEY)
  .then((v) => {
    state = v ? (JSON.parse(v) as OnDuty) : null;
  })
  .catch(() => {})
  .finally(() => {
    loaded = true;
    emit();
  });

/** Name for the request header (sync — read on every GraphQL call). */
export function getOnDutyName(): string | undefined {
  return state?.name || undefined;
}

export async function setOnDuty(name: string, buildingId?: string) {
  await loading;
  state = { name: name.trim(), since: new Date().toISOString(), buildingId };
  pickerRequested = false;
  emit();
  await AsyncStorage.setItem(KEY, JSON.stringify(state));
}

export async function clearOnDuty() {
  await loading;
  state = null;
  emit();
  await AsyncStorage.removeItem(KEY);
}

/** Open the "¿Quién está de turno?" picker from anywhere (e.g. the home pill). */
export function requestOnDutyPicker() {
  pickerRequested = true;
  emit();
}
export function dismissOnDutyPicker() {
  pickerRequested = false;
  emit();
}

/** Nobody picked yet, picked for another building, or the pick is stale. */
export function onDutyStale(s: OnDuty | null, buildingId?: string): boolean {
  if (!s?.name) return true;
  if (buildingId && s.buildingId && s.buildingId !== buildingId) return true;
  return Date.now() - new Date(s.since).getTime() > ON_DUTY_MAX_MS;
}

export function useOnDuty() {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return { onDuty: state, loaded, pickerRequested };
}

/** "Juan Carlos Mejía Rosales" → "Juan Carlos M." (fits a pill). */
export function shortName(full: string): string {
  const parts = full.trim().split(/\s+/);
  if (parts.length <= 2) return full.trim();
  // Assume the last two words are surnames (Mexican naming): keep given names + first initial.
  const given = parts.slice(0, parts.length - 2).join(' ');
  return `${given} ${parts[parts.length - 2][0]}.`;
}
