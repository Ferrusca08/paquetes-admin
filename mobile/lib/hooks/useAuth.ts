import { createContext, useContext } from 'react';
import {
  getCurrentUser,
  fetchAuthSession,
  signOut as amplifySignOut,
} from 'aws-amplify/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';

/** Admins aren't tied to one building: the one they picked lives on the device. */
const ADMIN_BUILDING_KEY = 'admin.buildingId';
export const saveAdminBuilding = (id: string) => AsyncStorage.setItem(ADMIN_BUILDING_KEY, id);
/** Last signed-in user, so the app opens without internet (the caseta works offline). */
const LAST_USER_KEY = 'auth.lastUser';
const loadAdminBuilding = () => AsyncStorage.getItem(ADMIN_BUILDING_KEY).catch(() => null);

// ─── Types ────────────────────────────────────────────────────

export type UserRole = 'GUARD' | 'RESIDENT' | 'ADMIN';

export type AuthUser = {
  sub: string;
  email: string;
  role: UserRole;
  buildingId: string | null;
  residentId: string | null;
};

export type AuthContextType = {
  user: AuthUser | null;
  isLoading: boolean;
  signOut: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /** Admin only: switch the building every screen works on. */
  selectBuilding: (buildingId: string) => Promise<void>;
};

// ─── Context ──────────────────────────────────────────────────

export const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  signOut: async () => {},
  refreshUser: async () => {},
  selectBuilding: async () => {},
});

export const useAuth = () => useContext(AuthContext);

// ─── Helpers ─────────────────────────────────────────────────

export async function loadCurrentUser(): Promise<AuthUser | null> {
  let userId: string;
  try {
    ({ userId } = await getCurrentUser()); // from the phone, needs no internet
  } catch {
    return null; // nobody is signed in
  }
  try {
    const session = await fetchAuthSession();
    const claims = session.tokens?.idToken?.payload;
    if (!claims) return await lastUser(userId);
    const groups = (claims['cognito:groups'] as string[]) ?? [];
    const claim = (k: string) => (typeof claims[k] === 'string' ? (claims[k] as string) : null);

    const role: UserRole | null = groups.includes('guardias')
      ? 'GUARD'
      : groups.includes('residentes')
        ? 'RESIDENT'
        : groups.includes('admins')
          ? 'ADMIN'
          : null;

    if (!role) return null;

    const ownBuilding = claim('custom:buildingId');
    const user: AuthUser = {
      sub: userId,
      email: claim('email') ?? '',
      role,
      buildingId: role === 'ADMIN' ? ownBuilding ?? (await loadAdminBuilding()) : ownBuilding,
      residentId: claim('custom:residentId'),
    };
    AsyncStorage.setItem(LAST_USER_KEY, JSON.stringify(user)).catch(() => undefined);
    return user;
  } catch {
    // The session expired and there is no internet to renew it: keep the person
    // in. Anything that needs the server asks for the session again.
    return lastUser(userId);
  }
}

async function lastUser(sub: string): Promise<AuthUser | null> {
  try {
    const u = JSON.parse((await AsyncStorage.getItem(LAST_USER_KEY)) || 'null') as AuthUser | null;
    return u?.sub === sub ? u : null;
  } catch {
    return null;
  }
}

export async function appSignOut(): Promise<void> {
  // The local copies hold names, phones and apartments: they leave with the
  // session. What the caseta still has to send stays in its own queue.
  try {
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith('pt_cache_'));
    await AsyncStorage.multiRemove([ADMIN_BUILDING_KEY, LAST_USER_KEY, ...keys]);
  } catch {
    // best effort
  }
  await amplifySignOut();
}
