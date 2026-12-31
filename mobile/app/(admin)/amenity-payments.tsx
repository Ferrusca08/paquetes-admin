/** Administration — payments of amenity bookings: receipts to approve or reject, and who hasn't paid. */
import { useCallback, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { adminListReservationPayments, adminReviewReservationPayment } from '../../lib/graphql/admin';
import { MIN_DETAIL, PAY_STATUS, pesos, REJECT_REASONS, untilText, type ReservationPayment } from '../../lib/reservationPay';
import { adminClient, errMsg, paymentRange, Sheet, useAdminBuilding } from '../../components/admin/kit';
import { SelectField } from '../../components/SelectField';
import { PhotoThumbs } from '../../components/PhotoStrip';
import { Badge, Button, EmptyState, haptic, PressableScale, SectionHeader, SkeletonList } from '../../components/ui';
import { colors, fontSize, radius, spacing } from '../../lib/theme';

type Booking = {
  id: string; amenityName: string; residentName: string; towerName?: string | null; unitNumber?: string | null;
  date: string; startTime: string; endTime: string; fullDay?: boolean | null; payment: ReservationPayment;
};
const when = (r: Booking) =>
  `${new Date(`${r.date}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' })}, ${r.fullDay ? 'todo el día' : `${r.startTime} a ${r.endTime}`}`;
const unit = (r: Booking) => [r.towerName, r.unitNumber].filter(Boolean).join(' ');

export default function AmenityPaymentsScreen() {
  const { buildingId } = useAdminBuilding();
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<Booking[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Booking | null>(null);
  // Rejecting asks for both: the reason (goes in the notice) and the explanation.
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [detail, setDetail] = useState('');
  const [busy, setBusy] = useState<'yes' | 'no' | null>(null);

  const load = useCallback(async () => {
    if (!buildingId) return;
    try {
      const r = (await adminClient.graphql({ query: adminListReservationPayments, variables: { buildingId, ...paymentRange() } })) as { data: { listReservations: { items: (Booking & { payment: ReservationPayment | null })[] } } };
      setItems(r.data.listReservations.items.filter((x) => x.payment && x.payment.status !== 'PAID'));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [buildingId]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const review = async (approve: boolean) => {
    if (!open) return;
    setBusy(approve ? 'yes' : 'no');
    try {
      await adminClient.graphql({ query: adminReviewReservationPayment, variables: { input: { buildingId, reservationId: open.id, approve, ...(approve ? {} : { reason, detail: detail.trim() }) } } });
      haptic('success');
      setOpen(null);
      load();
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo guardar', errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  const toReview = (items ?? []).filter((x) => x.payment.status === 'IN_REVIEW');
  const unpaid = (items ?? []).filter((x) => x.payment.status === 'PENDING');
  const row = (r: Booking) => (
    <PressableScale key={r.id} onPress={() => { setRejecting(false); setReason(''); setDetail(''); setOpen(r); }} scaleTo={0.985} style={styles.row} accessibilityRole="button">
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.name}>{r.amenityName} · {pesos(r.payment.amount)}</Text>
        <Text style={styles.meta}>{r.residentName} · {unit(r)}</Text>
        <Text style={styles.meta}>{when(r)}</Text>
        <View style={{ marginTop: 8, alignSelf: 'flex-start' }}>
          <Badge {...PAY_STATUS[r.payment.status]} label={r.payment.status === 'PENDING' && r.payment.payBy ? `Vence ${untilText(r.payment.payBy)}` : r.payment.reviewBy ? `Se aprueba sola ${untilText(r.payment.reviewBy)}` : 'Por revisar'} />
        </View>
      </View>
    </PressableScale>
  );
  const sent = open?.payment.status === 'IN_REVIEW';

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={{ padding: spacing.md, paddingBottom: insets.bottom + spacing.xl, flexGrow: 1 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} tintColor={colors.primary} />}
      >
        {items === null ? (
          failed ? <EmptyState icon="wifi-off" title="No pudimos cargar los pagos" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={load} /> : <SkeletonList rows={3} />
        ) : !items.length ? (
          <EmptyState icon="check-circle" title="Todo al día" text="No hay pagos de amenidades por revisar." />
        ) : (
          <>
            {toReview.length ? <><SectionHeader title={`Por revisar (${toReview.length})`} /><View style={{ gap: spacing.sm }}>{toReview.map(row)}</View></> : null}
            {unpaid.length ? <><SectionHeader title={`Falta que paguen (${unpaid.length})`} /><View style={{ gap: spacing.sm }}>{unpaid.map(row)}</View></> : null}
          </>
        )}
      </ScrollView>

      <Sheet
        visible={!!open}
        title={open ? `${open.amenityName}, ${pesos(open.payment.amount)}` : ''}
        subtitle={open ? `${open.residentName} · ${unit(open)} · ${when(open)}` : undefined}
        onClose={() => setOpen(null)}
        footer={
          sent && rejecting ? (
            <View style={{ flexDirection: 'row', gap: spacing.sm }}>
              <Button title="Volver" variant="ghost" onPress={() => setRejecting(false)} disabled={!!busy} style={{ flex: 1 }} />
              <Button title="Rechazar" variant="danger" icon="x" onPress={() => review(false)} loading={busy === 'no'} disabled={!!busy || !reason || detail.trim().length < MIN_DETAIL} style={{ flex: 1.4 }} />
            </View>
          ) : sent ? (
            <View style={{ flexDirection: 'row', gap: spacing.sm }}>
              <Button title="Rechazar" variant="danger" icon="x" onPress={() => setRejecting(true)} disabled={!!busy} style={{ flex: 1 }} />
              <Button title="Aprobar" icon="check" onPress={() => review(true)} loading={busy === 'yes'} disabled={!!busy} style={{ flex: 1.4 }} />
            </View>
          ) : (
            <Button title="Marcar como pagada" icon="check" onPress={() => review(true)} loading={busy === 'yes'} disabled={!!busy} />
          )
        }
      >
        {sent && rejecting ? (
          <>
            <Text style={[styles.label, { marginTop: 0 }]}>¿Por qué lo rechazas?</Text>
            <SelectField value={reason} options={REJECT_REASONS} onChange={setReason} title="Motivo del rechazo" placeholder="Elige el motivo" accessibilityLabel="Motivo del rechazo" />
            <Text style={styles.label}>Explícale con más detalle</Text>
            <TextInput value={detail} onChangeText={setDetail} multiline placeholder="Ej. Transferiste $1,000 y la reserva cuesta $1,500. Faltan $500." placeholderTextColor={colors.gray400} style={[styles.input, styles.area]} maxLength={500} accessibilityLabel="Explicación del rechazo" />
            <Text style={styles.hint}>El residente recibe el motivo en una notificación y lee la explicación en su historial. Tendrá 12 horas para mandar otro comprobante.</Text>
          </>
        ) : sent && open?.payment.receiptUrl ? (
          <>
            <PhotoThumbs urls={[open.payment.receiptUrl]} size={140} />
            <Text style={styles.hint}>Revisa que diga {pesos(open.payment.amount)} a la cuenta {open.payment.account} ({open.payment.bankName}), concepto "{open.payment.concept}".</Text>
            {open.payment.reviewBy ? <Text style={styles.hint}>Si no lo revisas, se aprueba sola {untilText(open.payment.reviewBy)}.</Text> : null}
            {(open.payment.attempts ?? []).map((a) => <Text key={a.reviewedAt} style={styles.hint}>Antes rechazaste otro: {a.reason}. {a.detail}</Text>)}
          </>
        ) : (
          <Text style={styles.hint}>Todavía no manda su comprobante. Si te pagó en la oficina, márcala como pagada.</Text>
        )}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  row: { flexDirection: 'row', padding: 14, borderRadius: radius.lg, backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray100 },
  name: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  hint: { fontSize: fontSize.base, lineHeight: 21, color: colors.gray600, marginTop: spacing.sm },
  label: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, marginBottom: 6 },
  area: { minHeight: 96, paddingTop: 12, textAlignVertical: 'top' },
  input: { borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: 14, minHeight: 48, fontSize: fontSize.base, color: colors.text },
});
