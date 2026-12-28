/**
 * Resident — Finanzas: balance, how to pay (bank + CLABE + personal SPEI
 * reference, each copyable), upload of payment receipts (photo of the
 * transfer/deposit, reviewed by the administration), charges and payments.
 */
import { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, RefreshControl, ScrollView, Clipboard, Pressable, Image, Modal } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../lib/hooks/useAuth';
import { useProfile } from '../../lib/hooks/useProfile';
import { listUnitCharges, listUnitPayments, getUnitBalance, getFinanceConfig, listMyPaymentReceipts } from '../../lib/graphql/operations';
import { ReceiptSheet } from '../../components/ReceiptSheet';
import { colors, spacing, fontSize, radius, fonts } from '../../lib/theme';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FadeIn,
  haptic,
  IconBubble,
  SectionHeader,
  Segmented,
  SkeletonList,
  useTabBarSpace,
} from '../../components/ui';
import { More } from '../../components/flow';

type Charge = {
  id: string;
  type: string;
  status: string;
  description: string;
  amount: number;
  lateFee: number | null;
  totalDue: number;
  period: string;
  dueDate: string;
  paidAmount: number | null;
  paidAt: string | null;
  createdAt: string;
};
type Payment = {
  id: string;
  amount: number;
  method: string;
  speiReference: string | null;
  notes: string | null;
  createdAt: string;
};
type Balance = {
  unitId: string;
  balance: number;
  speiReference: string;
  lastPaymentAt: string | null;
  towerName: string | null;
  unitNumber: string | null;
};
type Receipt = {
  id: string;
  amount: number;
  paidDate: string;
  method: string;
  notes: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewNote: string | null;
  imageUrl: string;
  createdAt: string;
};
type Config = { bankName?: string | null; bankClabe?: string | null; bankHolder?: string | null; monthlyFee: number };

const client = generateClient();
const money = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fmtYmd = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return d ? `${d} de ${MONTHS[m - 1]}` : `${MONTHS[m - 1]} ${y}`;
};
const todayYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
/** "Cuota de mantenimiento 2026-12" → "… diciembre 2026" */
const nice = (t: string) => t.replace(/\b(\d{4})-(0[1-9]|1[0-2])$/, (_, y, m) => `${MONTHS[+m - 1]} ${y}`);
const isOpen = (c: { status: string }) => c.status !== 'PAID' && c.status !== 'WAIVED';
const methodLabel: Record<string, string> = { SPEI: 'Transferencia SPEI', CASH: 'Efectivo', CHECK: 'Cheque', DEPOSIT: 'Depósito', OTHER: 'Otro' };
const receiptStatus: Record<string, { label: string; color: string; bg: string; icon: 'clock' | 'check' | 'x' }> = {
  PENDING: { label: 'En revisión', color: colors.warning, bg: colors.warningLight, icon: 'clock' },
  APPROVED: { label: 'Aprobado', color: colors.success, bg: colors.successLight, icon: 'check' },
  REJECTED: { label: 'Rechazado', color: '#C4262B', bg: colors.errorLight, icon: 'x' },
};
const chargeStatus: Record<string, { label: string; color: string; bg: string }> = {
  PENDING: { label: 'Pendiente', color: colors.warning, bg: colors.warningLight },
  PAID: { label: 'Pagado', color: colors.success, bg: colors.successLight },
  OVERDUE: { label: 'Vencido', color: '#C4262B', bg: colors.errorLight },
  PARTIAL: { label: 'Parcial', color: colors.primary, bg: colors.primaryLight },
  WAIVED: { label: 'Condonado', color: colors.gray600, bg: colors.gray100 },
};

export default function FinanceScreen() {
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  // Charges and balances are per unit — use the resident's unitId (not residentId).
  const { profile, loading: profileLoading } = useProfile();
  const unitId = profile?.unitId;
  const buildingId = user?.buildingId;

  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'charges' | 'payments' | 'receipts'>('charges');
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [viewing, setViewing] = useState<Receipt | null>(null);
  const [balance, setBalance] = useState<Balance | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [charges, setCharges] = useState<Charge[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState('');
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!unitId || !buildingId) return;
    const res = await Promise.allSettled([
      client.graphql({ query: getUnitBalance, variables: { buildingId, unitId } }),
      client.graphql({ query: listUnitCharges, variables: { unitId, limit: 50 } }),
      client.graphql({ query: listUnitPayments, variables: { unitId, limit: 50 } }),
      client.graphql({ query: getFinanceConfig, variables: { buildingId } }),
      client.graphql({ query: listMyPaymentReceipts }),
    ]);
    const [b, c, p, f, r] = res.map((x) => (x.status === 'fulfilled' ? (x.value as any)?.data : null));
    if (r) setReceipts(r.listMyPaymentReceipts.items);
    // Never show "al corriente" just because the balance could not be read.
    setFailed(!b);
    if (b) setBalance(b.getUnitBalance ?? null);
    if (c) setCharges(c.listUnitCharges.items);
    if (p) setPayments(p.listUnitPayments.items);
    if (f) setConfig(f.getFinanceConfig ?? null);
  }, [unitId, buildingId]);

  useEffect(() => {
    if (!unitId) {
      if (!profileLoading) setLoading(false);
      return;
    }
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load, unitId, profileLoading]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const copy = (label: string, value?: string | null) => {
    if (!value) return;
    Clipboard.setString(value);
    haptic('success');
    setCopied(label);
    setTimeout(() => setCopied((c) => (c === label ? '' : c)), 2000);
  };

  if (!loading && !unitId) {
    return (
      <View style={[styles.flex, { justifyContent: 'center' }]}>
        <EmptyState icon="link" title="Tu cuenta no está vinculada" text="Pide a la administración que vincule tu cuenta con tu departamento." />
      </View>
    );
  }

  if (!loading && failed && !balance) {
    return (
      <View style={[styles.flex, { justifyContent: 'center' }]}>
        <EmptyState icon="wifi-off" title="No pudimos cargar tu estado de cuenta" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={() => { setLoading(true); load().finally(() => setLoading(false)); }} />
      </View>
    );
  }

  const owes = (balance?.balance ?? 0) > 0;
  const nextDue = charges
    .filter((c) => c.status === 'PENDING' || c.status === 'OVERDUE' || c.status === 'PARTIAL')
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
  const list = tab === 'charges' ? charges : tab === 'payments' ? payments : receipts;
  const inReview = receipts.filter((x) => x.status === 'PENDING').length;

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={[styles.content, { paddingBottom: bottom }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
    >
      {loading ? (
        <SkeletonList rows={3} />
      ) : (
        <>
          {/* Balance */}
          <FadeIn>
            <View style={[styles.balance, { backgroundColor: owes ? colors.ink : '#0B5D3B' }]}>
              <Text style={styles.balanceLabel}>{owes ? 'SALDO PENDIENTE' : 'ESTÁS AL CORRIENTE'}</Text>
              <Text style={styles.balanceAmount}>{balance ? money(Math.max(balance.balance, 0)) : '$0.00'}</Text>
              <Text style={styles.balanceSub}>
                {owes && nextDue
                  ? `${nextDue.dueDate < todayYmd() ? 'Venció' : 'Vence'} el ${fmtYmd(nextDue.dueDate)}`
                  : balance?.lastPaymentAt
                    ? `Último pago: ${new Date(balance.lastPaymentAt).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' })}`
                    : 'Sin adeudos'}
              </Text>
              {balance && balance.balance < 0 ? (
                <View style={{ marginTop: 10 }}>
                  <Badge label={`Saldo a favor ${money(-balance.balance)}`} color={colors.white} bg="rgba(255,255,255,0.16)" />
                </View>
              ) : null}
            </View>
          </FadeIn>

          {/* How to pay */}
          {balance ? (
            <FadeIn index={1}>
              {(() => {
                const rows = (
                  <>
                    {config?.bankClabe ? (
                      <PayRow label="CLABE" value={config.bankClabe} mono onCopy={() => copy('clabe', config.bankClabe)} copied={copied === 'clabe'} />
                    ) : null}
                    <PayRow label="Concepto (tu referencia)" value={balance.speiReference} mono highlight onCopy={() => copy('ref', balance.speiReference)} copied={copied === 'ref'} />
                    {config?.bankHolder ? <PayRow label="A nombre de" value={config.bankHolder} /> : null}
                    {config?.bankName ? <PayRow label="Banco" value={config.bankName} last /> : null}
                  </>
                );
                // Nothing to pay: the bank details stay at hand, folded.
                return owes ? (
                  <>
                    <SectionHeader title="Cómo pagar" />
                    <Text style={styles.payIntro}>1. Copia estos datos y transfiere desde tu banco.</Text>
                    <Card padded={false}>{rows}</Card>
                    <Text style={[styles.payIntro, { marginTop: spacing.md }]}>2. Mándanos la foto de tu comprobante.</Text>
                  </>
                ) : (
                  <View style={{ marginTop: spacing.md }}><More title="Datos para pagar" summary="CLABE y referencia">{rows}</More></View>
                );
              })()}
              <Button
                title="Subir comprobante"
                icon="upload"
                variant={owes ? 'primary' : 'secondary'}
                onPress={() => setSheetOpen(true)}
                style={{ marginTop: spacing.sm }}
              />
              {inReview > 0 ? (
                <Pressable onPress={() => setTab('receipts')} style={styles.reviewNote} accessibilityRole="button">
                  <Feather name="clock" size={14} color={colors.warning} />
                  <Text style={styles.reviewNoteText}>
                    {inReview === 1 ? 'Tienes 1 comprobante en revisión' : `Tienes ${inReview} comprobantes en revisión`}
                  </Text>
                  <Feather name="chevron-right" size={14} color={colors.warning} />
                </Pressable>
              ) : null}
            </FadeIn>
          ) : null}

          {/* History */}
          <View style={{ marginTop: spacing.lg }}>
            <Segmented
              value={tab}
              onChange={setTab}
              options={[
                { value: 'charges', label: 'Cargos', count: charges.filter(isOpen).length },
                { value: 'payments', label: 'Pagos' },
                { value: 'receipts', label: 'Enviados', count: inReview },
              ]}
            />
          </View>
          <View style={{ gap: spacing.sm, marginTop: spacing.md }}>
            {list.length === 0 ? (
              tab === 'charges' ? (
                <EmptyState icon="file-text" title="Sin cargos" text="Aquí verás tus cuotas y cargos extraordinarios." />
              ) : tab === 'receipts' ? (
                <EmptyState icon="image" title="Sin comprobantes" text="Cuando pagues, sube aquí la foto de tu transferencia o depósito." />
              ) : (
                <EmptyState icon="credit-card" title="Sin pagos registrados" text="Cuando la administración registre tu pago aparecerá aquí." />
              )
            ) : tab === 'charges' ? (
              charges.map((c, i) => {
                const past = isOpen(c) && c.dueDate < todayYmd();
                const st = (past && c.status === 'PENDING' ? chargeStatus.OVERDUE : chargeStatus[c.status]) ?? chargeStatus.PENDING;
                return (
                  <FadeIn key={c.id} index={i}>
                    <Card>
                      <View style={styles.rowTop}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.rowTitle}>{nice(c.description)}</Text>
                          <Text style={styles.rowMeta}>{past ? 'Venció' : isOpen(c) ? 'Vence' : 'Vencía'} el {fmtYmd(c.dueDate)}</Text>
                        </View>
                        <Text style={styles.rowAmount}>{money(c.totalDue)}</Text>
                      </View>
                      <View style={styles.rowBottom}>
                        <Badge label={st.label} color={st.color} bg={st.bg} />
                        {(c.lateFee ?? 0) > 0 ? <Text style={styles.late}>Incluye recargo de {money(c.lateFee!)}</Text> : null}
                        {(c.paidAmount ?? 0) > 0 && c.status !== 'PAID' ? <Text style={styles.paid}>Abonado {money(c.paidAmount!)}</Text> : null}
                      </View>
                    </Card>
                  </FadeIn>
                );
              })
            ) : tab === 'receipts' ? (
              receipts.map((r, i) => {
                const st = receiptStatus[r.status] ?? receiptStatus.PENDING;
                return (
                  <FadeIn key={r.id} index={i}>
                    <Card style={styles.receipt}>
                      <Pressable onPress={() => setViewing(r)} accessibilityRole="imagebutton" accessibilityLabel="Ver comprobante">
                        <Image source={{ uri: r.imageUrl }} style={styles.thumb} />
                      </Pressable>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.rowTitle}>{money(r.amount)}</Text>
                        <Text style={styles.rowMeta}>
                          {methodLabel[r.method] ?? r.method} · {fmtYmd(r.paidDate)}
                        </Text>
                        <View style={{ marginTop: 8, alignSelf: 'flex-start' }}>
                          <Badge label={st.label} color={st.color} bg={st.bg} />
                        </View>
                        {r.status === 'REJECTED' && r.reviewNote ? <Text style={styles.rejected}>Motivo: {r.reviewNote}</Text> : null}
                      </View>
                    </Card>
                  </FadeIn>
                );
              })
            ) : (
              payments.map((p, i) => (
                <FadeIn key={p.id} index={i}>
                  <Card style={styles.payment}>
                    <IconBubble icon="check" color={colors.success} bg={colors.successLight} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.rowTitle}>{methodLabel[p.method] ?? p.method}</Text>
                      <Text style={styles.rowMeta}>
                        {new Date(p.createdAt).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}
                        {p.notes ? ` · ${p.notes}` : ''}
                      </Text>
                    </View>
                    <Text style={[styles.rowAmount, { color: colors.success }]}>{money(p.amount)}</Text>
                  </Card>
                </FadeIn>
              ))
            )}
          </View>
        </>
      )}

      <ReceiptSheet
        visible={sheetOpen}
        onClose={() => setSheetOpen(false)}
        suggestedAmount={owes ? balance?.balance : undefined}
        onSent={() => {
          setSheetOpen(false);
          setTab('receipts');
          load();
        }}
      />

      <Modal visible={!!viewing} transparent animationType="fade" onRequestClose={() => setViewing(null)}>
        <View style={styles.viewer}>
          {viewing ? <Image source={{ uri: viewing.imageUrl }} style={styles.viewerImg} resizeMode="contain" accessibilityLabel="Comprobante" /> : null}
          <Pressable
            onPress={() => setViewing(null)}
            style={[styles.viewerClose, { top: insets.top + 12 }]}
            accessibilityRole="button"
            accessibilityLabel="Cerrar"
            hitSlop={8}
          >
            <Feather name="x" size={22} color={colors.white} />
          </Pressable>
        </View>
      </Modal>
    </ScrollView>
  );
}

function PayRow({
  label,
  value,
  mono,
  highlight,
  onCopy,
  copied,
  last,
}: {
  label: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
  onCopy?: () => void;
  copied?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.payRow, !last && styles.payDivider, highlight && styles.payHighlight]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.payLabel}>{label}</Text>
        <Text style={[styles.payValue, mono && styles.mono, highlight && { color: colors.primaryDark }]} selectable>{value}</Text>
      </View>
      {onCopy ? (
        <Pressable
          onPress={onCopy}
          style={[styles.copyBtn, copied && { backgroundColor: colors.successLight }]}
          accessibilityRole="button"
          accessibilityLabel={copied ? `${label} copiada` : `Copiar ${label}`}
          hitSlop={4}
        >
          <Feather name={copied ? 'check' : 'copy'} size={16} color={copied ? colors.success : colors.primary} />
          <Text style={[styles.copyText, copied && { color: colors.success }]}>{copied ? 'Copiado' : 'Copiar'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md },

  balance: { borderRadius: radius.xl, padding: spacing.lg },
  balanceLabel: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 1.4 },
  balanceAmount: { fontFamily: fonts.display, fontSize: 40, color: colors.white, marginTop: 6, letterSpacing: -1 },
  balanceSub: { color: 'rgba(255,255,255,0.82)', fontSize: fontSize.sm, marginTop: 4, fontWeight: '500' },

  payIntro: { fontSize: 16, lineHeight: 22, fontWeight: '600', color: colors.text, marginBottom: spacing.sm },
  payRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: spacing.md, paddingVertical: 12 },
  payDivider: { borderBottomWidth: 1, borderBottomColor: colors.gray100 },
  payHighlight: { backgroundColor: '#F5F8FF', borderBottomLeftRadius: radius.lg, borderBottomRightRadius: radius.lg },
  payLabel: { fontSize: fontSize.xs, color: colors.textMuted, fontWeight: '600' },
  payValue: { fontSize: fontSize.base, color: colors.text, fontWeight: '600', marginTop: 2 },
  mono: { fontFamily: fonts.displayBold, letterSpacing: 1, fontSize: 16 },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12, borderRadius: 10, backgroundColor: colors.primaryLight },
  copyText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primary },

  rowTop: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  rowTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  rowMeta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  rowAmount: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  rowBottom: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' },
  late: { fontSize: fontSize.xs, color: '#C4262B', fontWeight: '600' },
  paid: { fontSize: fontSize.xs, color: colors.success, fontWeight: '600' },
  payment: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  reviewNote: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'center', marginTop: 10, minHeight: 32, paddingHorizontal: 8 },
  reviewNoteText: { fontSize: fontSize.sm, fontWeight: '600', color: colors.warning },
  receipt: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  thumb: { width: 64, height: 64, borderRadius: radius.md, backgroundColor: colors.gray100 },
  rejected: { fontSize: fontSize.xs, color: '#C4262B', marginTop: 6, fontWeight: '600' },
  viewer: { flex: 1, backgroundColor: 'rgba(5,12,24,0.94)', justifyContent: 'center' },
  viewerImg: { width: '100%', height: '80%' },
  viewerClose: { position: 'absolute', right: 16, width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
});
