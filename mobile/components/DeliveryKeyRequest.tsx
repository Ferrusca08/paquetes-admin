/** "Amazon está en la caseta": the carrier is waiting at the door for the resident's key. */
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { PressableScale } from './ui';
import type { DeliveryKey } from '../lib/hooks/useDeliveryKeys';
import { colors, fonts, fontSize, spacing } from '../lib/theme';

export function DeliveryKeyRequest({ request }: { request: DeliveryKey }) {
  return (
    <PressableScale
      style={styles.card}
      onPress={() => router.push({ pathname: '/(resident)/delivery-key', params: { requestId: request.id } } as never)}
      accessibilityRole="button"
      accessibilityLabel={`${request.carrier} está en la caseta y pide tu clave. Mandar clave`}
    >
      <View style={styles.icon}><Feather name="key" size={22} color={colors.ink} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.title}>{request.carrier} está en la caseta</Text>
        <Text style={styles.sub}>El repartidor pide tu clave. Toca para mandarla.</Text>
      </View>
      <Feather name="chevron-right" size={20} color={colors.white} />
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'center', gap: 14, borderRadius: 22, padding: spacing.md, backgroundColor: colors.ink },
  icon: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFD166' },
  title: { fontFamily: fonts.displayBold, fontSize: 17, lineHeight: 22, color: colors.white },
  sub: { fontSize: fontSize.sm, lineHeight: 19, color: 'rgba(255,255,255,0.88)', marginTop: 2 },
});
