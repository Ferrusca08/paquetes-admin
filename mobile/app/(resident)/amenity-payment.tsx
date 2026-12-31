/**
 * Resident — payment of an amenity booking: what to copy into the bank app and,
 * right there, the photo of the transfer. The administration approves it or says
 * why not. It is also its history: it still opens after the booking is gone.
 */
import { useCallback, useState } from 'react';
import { Clipboard, Image, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getReservationReceiptUploadUrl, myReservationPayments, sendReservationReceipt } from '../../lib/graphql/operations';
import { accountLabel, PAY_STATUS, pesos, untilText, type PaymentAttempt, type ReservationPayment } from '../../lib/reservationPay';
import { uploadToS3 } from '../../lib/upload';
import { Badge, Button, Card, EmptyState, haptic, KeyboardAwareScrollView, SkeletonList } from '../../components/ui';
import { PayRow } from '../../components/PayRow';
import { CallAdmin, PaymentDetails, Rejection, stamp } from '../../components/ReceiptReview';
import { ReceiptPhoto } from '../../components/ReceiptPhoto';
import { colors, fonts, fontSize, radius, spacing } from '../../lib/theme';

type Reservation = { id: string; amenityName: string; date: string; startTime: string; endTime: string; fullDay?: boolean | null; payment?: ReservationPayment | null };

const client = generateClient();

export default function AmenityPaymentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  // undefined: loading; null: it is gone (not paid in time, or cancelled)
  const [r, setR] = useState<Reservation | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = (await client.graphql({ query: myReservationPayments })) as { data: { myReservationPayments: Reservation[] } };
      setR(res.data.myReservationPayments.find((x) => x.id === id) ?? null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const copy = (label: string, value: string) => {
    Clipboard.setString(value);
    haptic('success');
    setCopied(label);
    setTimeout(() => setCopied((c) => (c === label ? '' : c)), 2000);
  };

  const send = async () => {
    if (!photo) { setError('Agrega la foto del comprobante.'); return; }
    setSending(true);
    setError('');
    try {
      const up = (await client.graphql({ query: getReservationReceiptUploadUrl, variables: { reservationId: id, fileExtension: 'jpg' } })) as {
        data: { getReservationReceiptUploadUrl: { uploadUrl: string; uploadKey: string } };
      };
      const { uploadUrl, uploadKey } = up.data.getReservationReceiptUploadUrl;
      try {
        await uploadToS3(uploadUrl, photo);
      } catch {
        throw new Error('No pudimos subir la foto. Intenta de nuevo.');
      }
      const done = (await client.graphql({ query: sendReservationReceipt, variables: { reservationId: id, uploadKey } })) as {
        data: { sendReservationReceipt: { payment: ReservationPayment } };
      };
      haptic('success');
      setPhoto(null);
      setR((cur) => (cur ? { ...cur, payment: done.data.sendReservationReceipt.payment } : cur));
    } catch (e) {
      haptic('error');
      const msg = (e as { errors?: { message?: string }[] })?.errors?.[0]?.message ?? (e as Error)?.message ?? '';
      setError(!msg || /network|fetch/i.test(msg) ? 'Sin conexión. Revisa tu internet e intenta de nuevo.' : msg);
      load();
    } finally {
      setSending(false);
    }
  };

  if (failed && !r) {
    return <View style={styles.center}><EmptyState icon="wifi-off" title="No pudimos cargar tu reserva" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={load} /></View>;
  }
  if (r === null || (r && !r.payment)) {
    return (
      <View style={styles.center}>
        <EmptyState
          icon="calendar"
          title={r ? 'Esta reserva no requiere pago' : 'Esta reserva ya no existe'}
          text={r ? 'No tienes que hacer nada más.' : 'Se canceló, o terminó el tiempo para pagar y el espacio se liberó. Puedes reservar de nuevo.'}
          action="Ir a Amenidades"
          onAction={() => router.navigate('/(resident)/(tabs)/amenities')}
        />
      </View>
    );
  }

  const p = r?.payment;
  const attempts = [...(p?.attempts ?? [])].reverse(); // newest first
  // The last rejection is explained at the top while it matters; the rest is history.
  const rejected = p && p.status === 'PENDING' && attempts[0]?.result === 'REJECTED' ? attempts[0] : null;
  const earlier = rejected ? attempts.slice(1) : p?.status === 'PAID' ? attempts.slice(1) : attempts;
  const day = r ? new Date(`${r.date}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' }) : '';
  return (
    <KeyboardAwareScrollView style={styles.flex} contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}>
      {!r || !p ? <SkeletonList rows={3} /> : (
        <>
          <View style={[styles.total, p.status === 'PAID' && !p.closed && { backgroundColor: '#0B5D3B' }]}>
            <Text style={styles.totalLabel}>{p.closed === 'EXPIRED' ? 'EL ESPACIO SE LIBERÓ' : p.closed ? 'RESERVA CANCELADA' : p.status === 'PAID' ? 'RESERVA APROBADA' : p.status === 'IN_REVIEW' ? 'PAGO ENVIADO' : 'TOTAL A PAGAR'}</Text>
            <Text style={styles.amount}>{pesos(p.amount)}</Text>
            <Text style={styles.what}>{r.amenityName}</Text>
            <Text style={styles.when}>{day.charAt(0).toUpperCase() + day.slice(1)}, {r.fullDay ? 'todo el día' : `de ${r.startTime} a ${r.endTime}`}</Text>
          </View>

          {p.status === 'PENDING' && !p.closed ? (
            <>
              <View style={styles.deadline}>
                <Feather name="clock" size={18} color={colors.warning} />
                <Text style={styles.deadlineText}>Paga antes de {p.payBy ? untilText(p.payBy) : 'un día'} o se liberará el espacio.</Text>
              </View>
              {rejected ? <View style={{ marginTop: spacing.sm }}><Rejection reason={rejected.reason} detail={rejected.detail} at={rejected.reviewedAt} receiptUrl={rejected.receiptUrl} phone={p.phone} /></View> : null}

              <Text style={styles.step}>{rejected ? '1. Si tienes que transferir de nuevo, estos son los datos.' : '1. Copia estos datos y transfiere desde tu banco.'}</Text>
              <Card padded={false}>
                {p.account ? <PayRow label={accountLabel(p.account)} value={p.account} mono onCopy={() => copy('cuenta', p.account!)} copied={copied === 'cuenta'} /> : null}
                <PayRow label="Monto" value={pesos(p.amount)} mono onCopy={() => copy('monto', String(p.amount))} copied={copied === 'monto'} />
                {p.concept ? <PayRow label="Concepto" value={p.concept} onCopy={() => copy('concepto', p.concept!)} copied={copied === 'concepto'} /> : null}
                {p.holder ? <PayRow label="A nombre de" value={p.holder} onCopy={() => copy('nombre', p.holder!)} copied={copied === 'nombre'} /> : null}
                {p.bankName ? <PayRow label="Banco" value={p.bankName} last /> : null}
              </Card>

              <Text style={styles.step}>2. Sube la foto o captura de tu comprobante.</Text>
              <ReceiptPhoto photo={photo} onChange={setPhoto} onError={setError} />
              {error ? <Text style={styles.error} accessibilityLiveRegion="assertive">{error}</Text> : null}
              <Button title="Enviar comprobante" icon="send" onPress={send} loading={sending} disabled={!photo} style={{ marginTop: spacing.md }} />
            </>
          ) : p.closed ? (
            <View style={{ gap: spacing.md }}>
              <Text style={[styles.statusText, { marginTop: spacing.lg }]}>{p.closed === 'EXPIRED' ? 'Terminó el tiempo para pagar. Puedes reservar de nuevo.' : 'Esta reserva se canceló. Si ya habías pagado, habla con la administración.'}</Text>
              {rejected ? <Rejection reason={rejected.reason} detail={rejected.detail} at={rejected.reviewedAt} receiptUrl={rejected.receiptUrl} phone={p.phone} /> : p.phone ? <CallAdmin phone={p.phone} /> : null}
              <PaymentDetails rows={[['Monto', pesos(p.amount)], ['Concepto', p.concept], ['A nombre de', p.holder], ['Banco', p.bankName]]} />
            </View>
          ) : (
            <View style={{ gap: spacing.md, marginTop: spacing.lg }}>
              <View style={{ alignSelf: 'center' }}><Badge {...PAY_STATUS[p.status]} /></View>
              <Text style={styles.statusText}>
                {p.status === 'PAID' ? 'Tu reserva está confirmada. ¡Disfrútala!' : 'Ya no corre el tiempo: tu espacio está apartado mientras la administración revisa tu pago. Te avisaremos.'}
              </Text>
              <PaymentDetails
                rows={[
                  ['Monto', pesos(p.amount)],
                  [p.account ? accountLabel(p.account) : 'Cuenta', p.account],
                  ['Banco', p.bankName],
                  ['A nombre de', p.holder],
                  ['Concepto', p.concept],
                  ['Enviado', p.sentAt ? stamp(p.sentAt) : null],
                  ['Aprobado', p.status === 'PAID' && attempts[0] ? stamp(attempts[0].reviewedAt) : null],
                ]}
              />
              {p.receiptUrl ? <Image source={{ uri: p.receiptUrl }} style={styles.receipt} resizeMode="contain" accessibilityLabel="Tu comprobante" /> : null}
              <Button title="Listo" variant="secondary" onPress={() => (router.canGoBack() ? router.back() : router.navigate('/(resident)/(tabs)/amenities'))} />
            </View>
          )}

          {earlier.length ? (
            <>
              <Text style={styles.step}>Historial de comprobantes</Text>
              <View style={{ gap: spacing.sm }}>{earlier.map((a) => <Attempt key={a.reviewedAt} a={a} />)}</View>
            </>
          ) : null}
        </>
      )}
    </KeyboardAwareScrollView>
  );
}

function Attempt({ a }: { a: PaymentAttempt }) {
  const ok = a.result === 'APPROVED';
  return (
    <Card style={{ flexDirection: 'row', gap: 12 }}>
      {a.receiptUrl ? <Image source={{ uri: a.receiptUrl }} style={styles.small} accessibilityLabel="Comprobante" /> : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ alignSelf: 'flex-start' }}><Badge label={ok ? 'Aprobado' : 'Rechazado'} color={ok ? colors.success : '#B42318'} bg={ok ? colors.successLight : colors.errorLight} icon={ok ? 'check' : 'x'} /></View>
        {ok ? null : <><Text style={[styles.fieldValue, { marginTop: 8 }]}>{a.reason}</Text><Text style={styles.rejectedText}>{a.detail}</Text></>}
        <Text style={styles.when2}>{stamp(a.reviewedAt)}</Text>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  center: { flex: 1, justifyContent: 'center', backgroundColor: colors.background },
  content: { padding: spacing.md },
  total: { borderRadius: radius.xl, padding: spacing.lg, backgroundColor: colors.ink },
  totalLabel: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 1.4 },
  amount: { fontFamily: fonts.display, fontSize: 40, color: colors.white, marginTop: 6, letterSpacing: -1 },
  what: { color: colors.white, fontSize: fontSize.md, fontWeight: '700', marginTop: 6 },
  when: { color: 'rgba(255,255,255,0.85)', fontSize: fontSize.base, marginTop: 2 },
  deadline: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, marginTop: spacing.md, borderRadius: radius.lg, backgroundColor: colors.warningLight },
  deadlineText: { flex: 1, fontSize: fontSize.base, lineHeight: 21, fontWeight: '600', color: colors.text },
  fieldValue: { fontSize: fontSize.base, fontWeight: '700', color: colors.text, marginTop: 1 },
  small: { width: 64, height: 64, borderRadius: radius.md, backgroundColor: colors.gray100 },
  when2: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 8 },
  rejectedText: { fontSize: fontSize.base, lineHeight: 21, color: colors.text, marginTop: 2 },
  step: { fontSize: 16, lineHeight: 22, fontWeight: '600', color: colors.text, marginTop: spacing.lg, marginBottom: spacing.sm },
  error: { fontSize: fontSize.base, fontWeight: '600', color: '#B42318', marginTop: spacing.sm },
  statusText: { fontSize: fontSize.md, lineHeight: 24, color: colors.gray700, textAlign: 'center' },
  receipt: { width: '100%', height: 320, borderRadius: radius.lg, backgroundColor: colors.gray100 },
});
