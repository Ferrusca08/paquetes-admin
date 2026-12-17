/**
 * The signed-in resident's profile (name, unit, building), cached per session
 * so every screen can show it without refetching.
 */
import { useCallback, useEffect, useState } from 'react';
import { generateClient } from 'aws-amplify/api';
import { getMyProfile } from '../graphql/operations';
import { useAuth } from './useAuth';

export type MyProfile = {
  id: string;
  buildingId: string;
  buildingName?: string | null;
  towerId: string;
  towerName?: string | null;
  unitId: string;
  unitNumber?: string | null;
  fullName: string;
  email?: string | null;
  phone?: string | null;
};

const client = generateClient();
let cache: { sub: string; profile: MyProfile | null } | null = null;
let inflight: Promise<MyProfile | null> | null = null;

async function fetchProfile(): Promise<MyProfile | null> {
  if (!inflight) {
    inflight = (client.graphql({ query: getMyProfile }) as Promise<{ data: { getMyProfile: MyProfile | null } }>)
      .then((r) => r.data.getMyProfile)
      .finally(() => (inflight = null));
  }
  return inflight;
}

export function useProfile() {
  const { user } = useAuth();
  const sub = user?.sub ?? '';
  const cached = cache && cache.sub === sub ? cache.profile : undefined;
  const [profile, setProfile] = useState<MyProfile | null | undefined>(cached);

  const reload = useCallback(async () => {
    if (!sub || user?.role !== 'RESIDENT') return null;
    try {
      const p = await fetchProfile();
      cache = { sub, profile: p };
      setProfile(p);
      return p;
    } catch {
      setProfile((prev) => prev ?? null);
      return null;
    }
  }, [sub, user?.role]);

  useEffect(() => {
    if (cached === undefined) reload();
  }, [reload]);

  return { profile, loading: profile === undefined, reload };
}

/** First name for greetings ("Ana" from "Ana Torres López"). */
export const firstName = (full?: string | null) => (full ?? '').trim().split(/\s+/)[0] || '';
