import { Stack, router } from 'expo-router';
import { Pressable, StyleSheet } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { colors, fonts } from '../../lib/theme';

/** Administration app: native tabs in (tabs); detail screens pushed over them. */
const detail = (title: string) => ({
  title,
  headerShown: true,
  headerShadowVisible: false,
  headerStyle: { backgroundColor: colors.background },
  headerTitleStyle: { fontFamily: fonts.displayBold, fontSize: 17, color: colors.text },
  headerLeft: () => (
    <Pressable
      onPress={() => (router.canGoBack() ? router.back() : router.navigate('/(admin)/(tabs)'))}
      style={styles.back}
      accessibilityRole="button"
      accessibilityLabel="Volver"
      hitSlop={8}
    >
      <Feather name="chevron-left" size={24} color={colors.text} />
    </Pressable>
  ),
});

export default function AdminLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="assistant" options={detail('Asistente')} />
      <Stack.Screen name="amenity-payments" options={detail('Amenidades pendientes')} />
      <Stack.Screen name="support" options={detail('Reportar un problema')} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  back: { marginLeft: 8, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
