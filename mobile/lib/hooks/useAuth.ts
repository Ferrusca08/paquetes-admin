import { createContext, useContext } from 'react';
import {
  getCurrentUser,
  fetchAuthSession,
  fetchUserAttributes,
  signOut as amplifySignOut,
} from 'aws-amplify/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';

/** Admins aren't tied to one building: the one they picked lives on the device. */
const ADMIN_BUILDING_KEY = 'admin.buildingId';
export const saveAdminBuilding = (id: string) => AsyncStorage.setItem(ADMIN_BUILDING_KEY, id);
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
  try {
    const { userId } = await getCurrentUser();
    const [session, attributes] = await Promise.all([
      fetchAuthSession(),
      fetchUserAttributes(),
    ]);

    const groups =
      (session.tokens?.idToken?.payload['cognito:groups'] as string[]) ?? [];

    const role: UserRole | null = groups.includes('guardias')
      ? 'GUARD'
      : groups.includes('residentes')
        ? 'RESIDENT'
        : groups.includes('admins')
          ? 'ADMIN'
          : null;

    if (!role) return null;

    const ownBuilding = attributes['custom:buildingId'] ?? null;
    return {
      sub: userId,
      email: attributes.email ?? '',
      role,
      buildingId: role === 'ADMIN' ? ownBuilding ?? (await loadAdminBuilding()) : ownBuilding,
      residentId: attributes['custom:residentId'] ?? null,
    };
  } catch {
    return null;
  }
}

export async function appSignOut(): Promise<void> {
  await AsyncStorage.removeItem(ADMIN_BUILDING_KEY).catch(() => undefined);
  await amplifySignOut();
}
