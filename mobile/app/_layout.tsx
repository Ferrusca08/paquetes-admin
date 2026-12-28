import '../lib/amplify'; // configure Amplify before anything else

import { useEffect, useRef, useState } from 'react';
import { Slot, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { Hub } from 'aws-amplify/utils';
import {
  AuthContext,
  AuthUser,
  loadCurrentUser,
  appSignOut,
  saveAdminBuilding,
} from '../lib/hooks/useAuth';
import { removePushToken, setupPushNotifications } from '../lib/notifications';
import { useNotificationOpen } from '../lib/openNotification';
import { installGlobalErrorHandler, setErrorContext } from '../lib/errors';

installGlobalErrorHandler();
import {
  useFonts,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from '@expo-google-fonts/plus-jakarta-sans';
import { View } from 'react-native';
import { colors } from '../lib/theme';

export default function RootLayout() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();
  const segments = useSegments();
  const navigationReady = useRef(false);
  const [fontsLoaded, fontError] = useFonts({
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
  });

  const refreshUser = async () => {
    const u = await loadCurrentUser();
    setUser(u);
  };

  const signOut = async () => {
    if (user?.role === 'RESIDENT' && user.residentId && user.buildingId) await removePushToken(user.residentId, user.buildingId);
    await appSignOut();
    setUser(null);
  };

  const selectBuilding = async (buildingId: string) => {
    await saveAdminBuilding(buildingId);
    setUser((u) => (u ? { ...u, buildingId } : u));
  };

  const maybeRegisterPushToken = (u: AuthUser | null) => {
    if (u?.role === 'RESIDENT' && u.residentId && u.buildingId) {
      setupPushNotifications(u.residentId, u.buildingId).catch((e) => console.warn("[notifications]", e));
    }
  };

  // Load user on mount
  useEffect(() => {
    loadCurrentUser()
      .then((u) => {
        setUser(u);
        maybeRegisterPushToken(u);
      })
      .finally(() => setIsLoading(false));
  }, []);

  // Listen to Amplify auth events (sign-in / sign-out from other screens)
  useEffect(() => {
    const unsubscribe = Hub.listen('auth', async ({ payload }) => {
      if (payload.event === 'signedIn') {
        const u = await loadCurrentUser();
        setUser(u);
        maybeRegisterPushToken(u);
      } else if (payload.event === 'signedOut') {
        setUser(null);
      }
    });
    return () => unsubscribe();
  }, []);

  useNotificationOpen(user, !isLoading && segments[0] === '(resident)');

  // Failures reported to UrbantIA carry the building and the screen.
  useEffect(() => {
    setErrorContext(user?.buildingId ?? null, segments.join('/') || 'app');
  }, [user?.buildingId, segments]);

  // Auth-based navigation guard
  useEffect(() => {
    if (isLoading) return;
    navigationReady.current = true;

    const inAuth = segments[0] === '(auth)';
    const inGuard = segments[0] === '(guard)';
    const inResident = segments[0] === '(resident)';
    const inAdmin = segments[0] === '(admin)';

    if (!user) {
      if (!inAuth) router.replace('/(auth)/login');
      return;
    }

    if (inAuth) {
      if (user.role === 'ADMIN') router.replace('/(admin)/(tabs)');
      else if (user.role === 'GUARD') router.replace('/(guard)/(tabs)');
      else router.replace('/(resident)/(tabs)');
      return;
    }

    // Redirect if in wrong role's section. Admins may also use the caseta screens.
    if (user.role === 'RESIDENT' && !inResident) {
      router.replace('/(resident)/(tabs)');
    } else if (user.role === 'GUARD' && !inGuard) {
      router.replace('/(guard)/(tabs)');
    } else if (user.role === 'ADMIN' && !inAdmin && !inGuard) {
      router.replace('/(admin)/(tabs)');
    }
  }, [user, isLoading, segments]);

  return (
    <AuthContext.Provider value={{ user, isLoading, signOut, refreshUser, selectBuilding }}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <StatusBar style="dark" />
          <Slot />
          {/* Cover until the brand font is ready (avoids a flash of fallback text). */}
          {fontsLoaded || fontError ? null : (
            <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.background }} />
          )}
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </AuthContext.Provider>
  );
}
