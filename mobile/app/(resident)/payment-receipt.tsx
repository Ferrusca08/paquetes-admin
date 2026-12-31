/**
 * Resident — record of one payment of the fees: the receipt that was sent and
 * what the administration decided. Opens from the history (`id` of a receipt, or
 * `payment` for one registered at the office) and from the notice.
 */
import { useCallback, useState } from 'react';
import { Image, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../lib/hooks/useAuth';
import { useProfile } from '../../lib/hooks/useProfile';
import { getFinanceConfig, listMyPaymentReceipts, listUnitPayments } from '../../lib/graphql/operations';
import { pesos } from '../../lib/reservationPay';
import { Badge, Button, EmptyState, SkeletonList } from '../../components/ui';
import { PaymentDetails, Rejection, stamp } from '../../components/ReceiptReview';
import { colors, fonts, fontSize, radius, spacing } from '../../lib/theme';

type Receipt = {
  id: string; amount: number; paidDate: string; method: string; notes?: string | null; status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewNote?: string | null; reviewDetail?: string | null; appliedTo?: string | null; sentAmount?: number | null; reviewedAt?: string | null; paymentId?: string | null; imageUrl: string; createdAt: string;
};
type Payment = { id: string; amount: number; method: string; speiReference?: string | null; notes?: string | null; createdAt: string };
type Config = { bankName?: string | null; bankClabe?: string | null; bankHolder?: string | null; adminPhone?: string | null };

const client = generateClient();
const METHOD: Record<string, string> = { SPEI: 'Transferencia', CASH: 'Efectivo', CHECK: 'Cheque', DEPOSIT: 'Depósito', OTHER: 'Otro' };
const longDay = (ymd: string) => new Date(`${ymd}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });
const HEAD = {
  PENDING: { label: 'EN REVISIÓN', bg: colors.ink },
  APPROVED: { label: 'PAGO APROBADO', bg: '#0B5D3B' },
  REJECTED: { label: 'PAGO RECHAZADO', bg: '#7A1B15' },
} as const;

export default function PaymentReceiptScreen() {
  const { id, payment } = useLocalSearchParams<{ id?: string; payment?: string }>();
  const { user } = useAuth();
  const { profile } = useProfile();
  const insets = useSafeAreaInsets();
  // undefined: loading; null: not found
  const [receipt, setReceipt] = useState<Receipt | null | undefined>(undefined);
  const [paid, setPaid] = useState<Payment | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [failed, setFailed] = useState(false);

  const unitId = profile?.unitId, buildingId = user?.buildingId;
  const load = useCallback(async () => {
    if (!buildingId || (payment && !unitId)) return;
    try {
      const [r, c, p] = (await Promise.all([
        client.graphql({ query: listMyPaymentReceipts }),
        // Only for the account and the phone: the record is useful without them.
        (client.graphql({ query: getFinanceConfig, variables: { buildingId } }) as Promise<unknown>).catch(() => null),
        payment ? client.graphql({ query: listUnitPayments, variables: { unitId, limit: 100 } }) : null,
      ])) as [{ data: { listMyPaymentReceipts: { items: Receipt[] } } }, { data: { getFinanceConfig: Config | null } } | null, { data: { listUnitPayments: { items: Payment[] } } } | null];
      const items = r.data.listMyPaymentReceipts.items;
      setReceipt(items.find((x) => (id ? x.id === id : x.paymentId === payment)) ?? null);
      setPaid(p?.data.listUnitPayments.items.find((x) => x.id === payment) ?? null);
      setConfig(c?.data.getFinanceConfig ?? null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id, payment, unitId, buildingId]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (failed && !receipt && !paid) {
    return <View style={styles.center}><EmptyState icon="wifi-off" title="No pudimos cargar el pago" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={load} /></View>;
  }
  if (receipt === null && !paid) {
    return <View style={styles.center}><EmptyState icon="file-text" title="No encontramos ese pago" text="Revisa tu historial en Finanzas." action="Ir a Finanzas" onAction={() => router.navigate('/(resident)/(tabs)/finance')} /></View>;
  }

  const r = receipt;
  const head = r ? HEAD[r.status] : { label: 'PAGO REGISTRADO', bg: '#0B5D3B' };
  const account = config?.bankClabe ? `${[config.bankName, config.bankHolder].filter(Boolean).join(', ')}\n${config.bankClabe}` : null;
  return (
    <ScrollView style={styles.flex} contentContainerStyle={{ padding: spacing.md, paddingBottom: insets.bottom + spacing.xl, gap: spacing.md }}>
      {!r && !paid ? <SkeletonList rows={3} /> : (
        <>
          <View style={[styles.head, { backgroundColor: head.bg }]}>
            <Text style={styles.headLabel}>{head.label}</Text>
            <Text style={styles.amount}>{pesos((r ?? paid!).amount)}</Text>
            <Text style={styles.when}>{r ? `Pagado el ${longDay(r.paidDate)}` : `Registrado el ${stamp(paid!.createdAt)}`}</Text>
          </View>

          {r?.status === 'REJECTED' ? (
            <>
              <Rejection reason={r.reviewNote} detail={r.reviewDetail} at={r.reviewedAt} phone={config?.adminPhone} />
              <Button title="Mandar otro comprobante" icon="upload" onPress={() => router.navigate('/(resident)/(tabs)/finance?upload=1' as never)} />
            </>
          ) : null}
          {r?.status === 'PENDING' ? <Text style={styles.note}>La administración está revisando tu comprobante. Te avisaremos cuando lo apruebe o si falta algo.</Text> : null}

          <Text style={styles.section}>Detalles del pago</Text>
          <PaymentDetails
            rows={
              r
                ? [
                    ['Se aplicó a', r.appliedTo],
                    ['Monto', pesos(r.amount)],
                    ['Monto que escribiste', r.sentAmount ? pesos(r.sentAmount) : null],
                    ['Fecha de pago', longDay(r.paidDate)],
                    ['Forma', METHOD[r.method] ?? r.method],
                    ['Cuenta', r.method === 'SPEI' || r.method === 'DEPOSIT' ? account : null],
                    ['Tu nota', r.notes],
                    ['Enviado', stamp(r.createdAt)],
                    [r.status === 'REJECTED' ? 'Rechazado' : 'Aprobado', r.reviewedAt ? stamp(r.reviewedAt) : null],
                    ['Nota de administración', r.status === 'APPROVED' ? r.reviewNote : null],
                  ]
                : [
                    ['Monto', pesos(paid!.amount)],
                    ['Forma', METHOD[paid!.method] ?? paid!.method],
                    ['Referencia', paid!.speiReference],
                    ['Nota', paid!.notes],
                    ['Registrado', stamp(paid!.createdAt)],
                  ]
            }
          />

          {r ? (
            <>
              <Text style={styles.section}>Comprobante</Text>
              <Image source={{ uri: r.imageUrl }} style={styles.photo} resizeMode="contain" accessibilityLabel="Foto del comprobante" />
            </>
          ) : (
            <View style={{ alignSelf: 'flex-start' }}><Badge label="Lo registró la administración, sin comprobante" color={colors.gray600} bg={colors.gray100} icon="info" /></View>
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  center: { flex: 1, justifyContent: 'center', backgroundColor: colors.background },
  head: { borderRadius: radius.xl, padding: spacing.lg },
  headLabel: { color: 'rgba(255,255,255,0.88)', fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 1.4 },
  amount: { fontFamily: fonts.display, fontSize: 40, color: colors.white, marginTop: 6, letterSpacing: -1 },
  when: { color: 'rgba(255,255,255,0.88)', fontSize: fontSize.base, marginTop: 2 },
  note: { fontSize: fontSize.base, lineHeight: 22, color: colors.gray700 },
  section: { fontSize: 16, fontWeight: '700', color: colors.text, marginTop: spacing.xs, marginBottom: -spacing.sm },
  photo: { width: '100%', height: 360, borderRadius: radius.lg, backgroundColor: colors.gray100 },
});
