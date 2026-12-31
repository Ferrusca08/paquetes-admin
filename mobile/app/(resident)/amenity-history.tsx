/** Resident — every amenity payment: open, approved, rejected, and of bookings already gone. */
import { useCallback, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { myReservationPayments } from '../../lib/graphql/operations';
import { PAY_STATUS, pesos, type ReservationPayment } from '../../lib/reservationPay';
import { Badge, EmptyState, PressableScale, SkeletonList } from '../../components/ui';
import { colors, fontSize, radius, spacing } from '../../lib/theme';

type Item = { id: string; amenityName: string; date: string; payment: ReservationPayment };
const client = generateClient();

function badge(p: ReservationPayment) {
  if (p.closed) return { label: p.closed === 'EXPIRED' ? 'Espacio liberado' : 'Cancelada', color: colors.gray600, bg: colors.gray100, icon: 'x' as const };
  if (p.status === 'PENDING' && p.note) return { label: 'Comprobante rechazado', color: '#B42318', bg: colors.errorLight, icon: 'x' as const };
  return PAY_STATUS[p.status];
}

export default function AmenityHistoryScreen() {
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<Item[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = (await client.graphql({ query: myReservationPayments })) as { data: { myReservationPayments: Item[] } };
      setItems(r.data.myReservationPayments);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{ padding: spacing.md, paddingBottom: insets.bottom + spacing.xl, gap: spacing.sm, flexGrow: 1 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} tintColor={colors.primary} />}
    >
      {items === null ? (
        failed ? <EmptyState icon="wifi-off" title="No pudimos cargar tus pagos" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={load} /> : <SkeletonList rows={3} />
      ) : !items.length ? (
        <EmptyState icon="credit-card" title="Sin pagos" text="Aquí verás los pagos de las amenidades que reserves." />
      ) : (
        items.map((x) => (
          <PressableScale key={x.id} onPress={() => router.push({ pathname: '/(resident)/amenity-payment', params: { id: x.id } } as never)} scaleTo={0.985} style={styles.row} accessibilityRole="button">
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.name}>{x.amenityName} · {pesos(x.payment.amount)}</Text>
              <Text style={styles.meta}>Reserva del {new Date(`${x.date}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}</Text>
              <View style={{ marginTop: 8, alignSelf: 'flex-start' }}><Badge {...badge(x.payment)} /></View>
            </View>
            <Feather name="chevron-right" size={20} color={colors.gray400} />
          </PressableScale>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: radius.lg, backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray100 },
  name: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
});
