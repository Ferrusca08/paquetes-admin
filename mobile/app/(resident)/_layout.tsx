import { Stack, router } from 'expo-router';
import { Pressable, StyleSheet } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { colors, fonts } from '../../lib/theme';
import { useAuth } from '../../lib/hooks/useAuth';
import { useModules } from '../../lib/hooks/useModules';
import { AssistantHeaderButton } from '../../components/AssistantButton';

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
  const { user } = useAuth();
  const { has } = useModules();
  const ask = !!user?.residentId && has('ASSISTANT');
  const withAsk = (title: string) => ({ ...detail(title), headerRight: ask ? () => <AssistantHeaderButton href="/(resident)/assistant" /> : undefined });
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="assistant" options={detail('Asistente')} />
      <Stack.Screen name="community" options={withAsk('Comunidad')} />
      <Stack.Screen name="household" options={withAsk('Mi hogar')} />
      <Stack.Screen name="assemblies" options={withAsk('Asambleas')} />
      <Stack.Screen name="assembly" options={withAsk('Asamblea')} />
      <Stack.Screen name="payment-receipt" options={detail('Detalle del pago')} />
      <Stack.Screen name="amenity-payment" options={detail('Pago de reserva')} />
      <Stack.Screen name="amenity-history" options={detail('Historial de pagos')} />
      <Stack.Screen name="delivery-key" options={detail('Clave del repartidor')} />
      <Stack.Screen name="[id]" options={withAsk('Detalle del paquete')} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  back: { marginLeft: 8, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
