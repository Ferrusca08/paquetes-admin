import { Stack, router } from 'expo-router';
import { useEffect } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '../../lib/hooks/useAuth';
import { OfflineBanner } from '../../components/OfflineBanner';
import { OnDutyPicker } from '../../components/OnDutyPicker';
import { startOfflineSync } from '../../lib/offline';
import { refreshPassCache } from '../../lib/passes';
import { colors, fonts } from '../../lib/theme';

/**
 * Guard area: native tabs (iOS 26 liquid glass bar, drag across tabs) live in
 * (tabs); screens pushed over them (Historial) are in this Stack, so the tab
 * bar hides while they're open.
 */
const detail = (title: string) => ({
  title,
  headerShown: true,
  headerShadowVisible: false,
  headerStyle: { backgroundColor: colors.background },
  headerTitleStyle: { fontFamily: fonts.displayBold, fontSize: 17, color: colors.text },
  headerLeft: () => (
    <Pressable
      onPress={() => (router.canGoBack() ? router.back() : router.navigate('/(guard)/(tabs)'))}
      style={styles.back}
      accessibilityRole="button"
      accessibilityLabel="Volver"
      hitSlop={8}
    >
      <Feather name="chevron-left" size={24} color={colors.text} />
    </Pressable>
  ),
});

export default function GuardLayout() {
  const { user } = useAuth();

  // Offline queue: watch connectivity and send pending records when back online.
  useEffect(() => startOfflineSync(), []);
  // Copy of today's/tomorrow's visit passes so QR passes validate without signal.
  useEffect(() => {
    const b = user?.buildingId;
    if (!b) return;
    refreshPassCache(b);
    const t = setInterval(() => refreshPassCache(b), 5 * 60_000);
    return () => clearInterval(t);
  }, [user?.buildingId]);

  return (
    <View style={{ flex: 1 }}>
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="history" options={detail('Historial de paquetes')} />
      </Stack>
      <OfflineBanner />
      {/* Shared caseta phone: who is acting (guards only; admins act as themselves). */}
      {user?.role === 'GUARD' && <OnDutyPicker buildingId={user.buildingId ?? undefined} />}
    </View>
  );
}

const styles = StyleSheet.create({
  back: { marginLeft: 8, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
