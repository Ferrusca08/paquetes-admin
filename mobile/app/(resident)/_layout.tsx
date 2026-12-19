import { Stack, router } from 'expo-router';
import { Pressable, StyleSheet } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { colors, fonts } from '../../lib/theme';

/**
 * Resident area: native tabs (iOS 26 liquid glass) in (tabs); detail screens
 * are pushed over them from this Stack.
 */
const detail = (title: string) => ({
  title,
  headerShown: true,
  headerShadowVisible: false,
  headerStyle: { backgroundColor: colors.background },
  headerTitleStyle: { fontFamily: fonts.displayBold, fontSize: 17, color: colors.text },
  headerLeft: () => (
    <Pressable
      onPress={() => (router.canGoBack() ? router.back() : router.navigate('/(resident)/(tabs)'))}
      style={styles.back}
      accessibilityRole="button"
      accessibilityLabel="Volver"
      hitSlop={8}
    >
      <Feather name="chevron-left" size={24} color={colors.text} />
    </Pressable>
  ),
});

export default function ResidentLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="assistant" options={detail('Asistente')} />
      <Stack.Screen name="finance" options={detail('Finanzas')} />
      <Stack.Screen name="household" options={detail('Mi hogar')} />
      <Stack.Screen name="assemblies" options={detail('Asambleas')} />
      <Stack.Screen name="assembly" options={detail('Asamblea')} />
      <Stack.Screen name="[id]" options={detail('Detalle del paquete')} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  back: { marginLeft: 8, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
