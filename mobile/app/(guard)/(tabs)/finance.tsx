import { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  FlatList,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Modal,
  Alert,
  TextInput,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import {
  getFinanceConfig,
  getFinanceSummary,
  listCharges,
  listPayments,
  listBalances,
  setFinanceConfig,
  generateMonthlyCharges,
  registerPayment,
  applyLateFees,
} from '../../../lib/graphql/operations';
import { PageHeader, KeyboardAwareScrollView, useSheetKeyboard } from '../../../components/ui';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';

type FinConfig = {
  monthlyFee: number;
  gracePeriodDays: number;
  lateFeePercent: number;
  bankName: string | null;
  bankClabe: string | null;
  bankHolder: string | null;
};
type Summary = {
  period: string;
  totalCharged: number;
  totalCollected: number;
  totalPending: number;
  totalOverdue: number;
  unitsTotal: number;
  unitsPaid: number;
  unitsOverdue: number;
};
type Charge = {
  id: string;
  unitId: string;
  towerName: string | null;
  unitNumber: string | null;
  residentName: string | null;
  type: string;
  status: string;
  description: string;
  amount: number;
  lateFee: number | null;
  totalDue: number;
  period: string;
  dueDate: string;
  paidAmount: number | null;
};
type UnitBal = {
  unitId: string;
  towerName: string | null;
  unitNumber: string | null;
  residentName: string | null;
  balance: number;
  speiReference: string;
  lastPaymentAt: string | null;
};

const client = generateClient();
const fmt = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;
const currentPeriod = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const statusCfg: Record<string, { label: string; color: string; bg: string }> = {
  PENDING: { label: 'Pendiente', color: colors.warning, bg: colors.warningLight },
  PAID: { label: 'Pagado', color: colors.success, bg: colors.successLight },
  OVERDUE: { label: 'Vencido', color: colors.error, bg: colors.errorLight },
  PARTIAL: { label: 'Parcial', color: colors.primary, bg: colors.primaryLight },
};

const METHODS = ['SPEI', 'CASH', 'CHECK', 'DEPOSIT', 'OTHER'] as const;
const methodLabel: Record<string, string> = {
  SPEI: 'SPEI', CASH: 'Efectivo', CHECK: 'Cheque', DEPOSIT: 'Depósito', OTHER: 'Otro',
};

export default function AdminFinanceScreen() {
  const { user } = useAuth();
  const buildingId = user?.buildingId;
  const isAdmin = user?.role === 'ADMIN';

  const [tab, setTab] = useState<'summary' | 'charges' | 'balances'>('summary');
  const [config, setConfig] = useState<FinConfig | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [chargesList, setChargesList] = useState<Charge[]>([]);
  const [balancesList, setBalancesList] = useState<UnitBal[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [period] = useState(currentPeriod);

  // modals
  const [showConfig, setShowConfig] = useState(false);
  const [showPayment, setShowPayment] = useState<Charge | null>(null);

  const load = useCallback(async () => {
    if (!buildingId) return;
    try {
      const [cfg, sum, chg, bal] = await Promise.all([
        client.graphql({ query: getFinanceConfig, variables: { buildingId } }),
        (client.graphql({ query: getFinanceSummary, variables: { buildingId, period } }) as Promise<any>).catch(() => null),
        client.graphql({ query: listCharges, variables: { buildingId, period, limit: 100 } }),
        client.graphql({ query: listBalances, variables: { buildingId } }),
      ]);
      setConfig((cfg as any).data.getFinanceConfig ?? null);
      setSummary(sum ? (sum as any).data.getFinanceSummary : null);
      setChargesList((chg as any).data.listCharges.items);
      setBalancesList((bal as any).data.listBalances.items);
    } catch {
      Alert.alert('Error', 'No se pudo cargar información financiera');
    }
  }, [buildingId, period]);

  useEffect(() => {
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const handleGenerate = () => {
    Alert.alert(
      'Generar cargos mensuales',
      `Se generarán los cargos de ${period} para todas las unidades. ¿Continuar?`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Generar',
          onPress: async () => {
            try {
              const r = await client.graphql({
                query: generateMonthlyCharges,
                variables: { input: { buildingId } },
              });
              const count = (r as any).data.generateMonthlyCharges;
              Alert.alert('Cargos generados', `Se crearon ${count} cargos para ${period}.`);
              await load();
            } catch (e) {
              const msg = (e as any)?.errors?.[0]?.message ?? 'Error al generar cargos';
              Alert.alert('Error', msg);
            }
          },
        },
      ],
    );
  };

  const handleLateFees = () => {
    Alert.alert(
      'Aplicar recargos',
      'Se aplicarán recargos a cargos vencidos fuera del periodo de gracia. ¿Continuar?',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Aplicar',
          onPress: async () => {
            try {
              const r = await client.graphql({ query: applyLateFees, variables: { buildingId } });
              const count = (r as any).data.applyLateFees;
              Alert.alert('Recargos aplicados', `Se aplicaron recargos a ${count} cargos.`);
              await load();
            } catch (e) {
              const msg = (e as any)?.errors?.[0]?.message ?? 'Error al aplicar recargos';
              Alert.alert('Error', msg);
            }
          },
        },
      ],
    );
  };

  if (!buildingId) {
    return (
      <View style={s.center}>
        <Text style={s.emptyTitle}>Sin edificio asignado</Text>
      </View>
    );
  }

  if (!isAdmin) {
    return (
      <View style={s.center}>
        <Feather name="lock" size={48} color={colors.gray400} style={{ marginBottom: spacing.md }} />
        <Text style={s.emptyTitle}>Solo administradores</Text>
        <Text style={s.emptyText}>Esta sección es exclusiva para administradores.</Text>
      </View>
    );
  }

  return (
    <View style={s.container}>
      <PageHeader title="Finanzas" subtitle="Cuotas, pagos y saldos del edificio" />
      <View style={s.tabs}>
        <TabBtn label="Resumen" active={tab === 'summary'} onPress={() => setTab('summary')} />
        <TabBtn label="Cargos" active={tab === 'charges'} onPress={() => setTab('charges')} />
        <TabBtn label="Morosos" active={tab === 'balances'} onPress={() => setTab('balances')} />
      </View>

      {loading ? (
        <View style={s.center}><ActivityIndicator size="large" color={colors.primary} /></View>
      ) : tab === 'summary' ? (
        <SummaryView
          summary={summary}
          config={config}
          period={period}
          refreshing={refreshing}
          onRefresh={onRefresh}
          onGenerate={handleGenerate}
          onLateFees={handleLateFees}
          onConfig={() => setShowConfig(true)}
        />
      ) : tab === 'charges' ? (
        <FlatList
          data={chargesList}
          keyExtractor={(i) => i.id}
          contentContainerStyle={chargesList.length === 0 ? s.centerContent : s.list}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={<EmptyState icon="file-text" title="Sin cargos" text={`No hay cargos para ${period}.`} />}
          renderItem={({ item }) => (
            <ChargeRow c={item} onPay={() => setShowPayment(item)} />
          )}
        />
      ) : (
        <FlatList
          data={balancesList.filter((b) => b.balance > 0).sort((a, b) => b.balance - a.balance)}
          keyExtractor={(i) => i.unitId}
          contentContainerStyle={balancesList.filter((b) => b.balance > 0).length === 0 ? s.centerContent : s.list}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={<EmptyState icon="check-circle" title="Sin morosos" text="Todas las unidades están al corriente." />}
          renderItem={({ item }) => <BalanceRow b={item} />}
        />
      )}

      {/* Config modal */}
      <ConfigModal
        visible={showConfig}
        config={config}
        buildingId={buildingId}
        onClose={() => setShowConfig(false)}
        onSaved={() => { setShowConfig(false); load(); }}
      />

      {/* Payment modal */}
      <PaymentModal
        visible={!!showPayment}
        charge={showPayment}
        buildingId={buildingId}
        adminEmail={user?.email ?? ''}
        onClose={() => setShowPayment(null)}
        onSaved={() => { setShowPayment(null); load(); }}
      />
    </View>
  );
}

function TabBtn({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <TouchableOpacity style={[s.tab, active && s.tabActive]} onPress={onPress} activeOpacity={0.7}>
      <Text style={[s.tabText, active && s.tabTextActive]}>{label}</Text>
    </TouchableOpacity>
  );
}

function SummaryView({ summary, config, period, refreshing, onRefresh, onGenerate, onLateFees, onConfig }: {
  summary: Summary | null; config: FinConfig | null; period: string;
  refreshing: boolean; onRefresh: () => void;
  onGenerate: () => void; onLateFees: () => void; onConfig: () => void;
}) {
  return (
    <ScrollView
      contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
    >
      {/* Period header */}
      <Text style={s.periodTitle}>Periodo: {period}</Text>

      {summary ? (
        <>
          {/* Stats grid */}
          <View style={s.statsRow}>
            <StatCard label="Cargado" value={fmt(summary.totalCharged)} color={colors.gray700} />
            <StatCard label="Cobrado" value={fmt(summary.totalCollected)} color={colors.success} />
          </View>
          <View style={s.statsRow}>
            <StatCard label="Pendiente" value={fmt(summary.totalPending)} color={colors.warning} />
            <StatCard label="Vencido" value={fmt(summary.totalOverdue)} color={colors.error} />
          </View>
          <View style={s.statsRow}>
            <StatCard label="Unidades pagadas" value={`${summary.unitsPaid}/${summary.unitsTotal}`} color={colors.success} />
            <StatCard label="Morosos" value={`${summary.unitsOverdue}`} color={colors.error} />
          </View>
        </>
      ) : (
        <View style={s.noSummary}>
          <Feather name="bar-chart-2" size={36} color={colors.gray300} />
          <Text style={s.noSummaryText}>No hay resumen para este periodo. Genera los cargos mensuales primero.</Text>
        </View>
      )}

      {/* Config preview */}
      {config && (
        <View style={s.configCard}>
          <View style={s.configHead}>
            <Text style={s.configTitle}>Configuración</Text>
            <TouchableOpacity onPress={onConfig}><Feather name="edit-2" size={18} color={colors.primary} /></TouchableOpacity>
          </View>
          <Text style={s.configLine}>Cuota mensual: {fmt(config.monthlyFee)}</Text>
          <Text style={s.configLine}>Gracia: {config.gracePeriodDays} días · Recargo: {config.lateFeePercent}%</Text>
          {config.bankName && <Text style={s.configLine}>Banco: {config.bankName} · CLABE: {config.bankClabe}</Text>}
        </View>
      )}

      {/* Action buttons */}
      <View style={s.actions}>
        <ActionBtn icon="refresh-cw" label="Generar cargos" onPress={onGenerate} color={colors.primary} />
        <ActionBtn icon="alert-triangle" label="Aplicar recargos" onPress={onLateFees} color={colors.warning} />
        {!config && <ActionBtn icon="settings" label="Configurar" onPress={onConfig} color={colors.gray600} />}
      </View>
    </ScrollView>
  );
}

function StatCard({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <View style={s.stat}>
      <Text style={s.statLabel}>{label}</Text>
      <Text style={[s.statValue, { color }]}>{value}</Text>
    </View>
  );
}

function ActionBtn({ icon, label, onPress, color }: { icon: string; label: string; onPress: () => void; color: string }) {
  return (
    <TouchableOpacity style={s.actionBtn} onPress={onPress} activeOpacity={0.8}>
      <Feather name={icon as any} size={18} color={color} />
      <Text style={[s.actionLabel, { color }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function ChargeRow({ c, onPay }: { c: Charge; onPay: () => void }) {
  const cfg = statusCfg[c.status] ?? statusCfg.PENDING;
  const unpaid = c.status !== 'PAID';
  return (
    <View style={s.card}>
      <View style={s.cardRow}>
        <View style={{ flex: 1 }}>
          <Text style={s.cardName}>{c.towerName} {c.unitNumber} — {c.residentName ?? 'Sin residente'}</Text>
          <Text style={s.cardMeta}>{c.description} · {fmt(c.totalDue)}</Text>
        </View>
        <View style={[s.badge, { backgroundColor: cfg.bg }]}>
          <Text style={[s.badgeText, { color: cfg.color }]}>{cfg.label}</Text>
        </View>
      </View>
      {unpaid && (
        <TouchableOpacity style={s.payBtn} onPress={onPay}>
          <Feather name="dollar-sign" size={14} color={colors.white} />
          <Text style={s.payBtnText}>Registrar pago</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function BalanceRow({ b }: { b: UnitBal }) {
  return (
    <View style={s.card}>
      <View style={s.cardRow}>
        <View style={{ flex: 1 }}>
          <Text style={s.cardName}>{b.towerName} {b.unitNumber}</Text>
          <Text style={s.cardMeta}>{b.residentName ?? 'Sin residente'} · Ref: {b.speiReference}</Text>
        </View>
        <Text style={[s.balAmount, { color: colors.error }]}>{fmt(b.balance)}</Text>
      </View>
    </View>
  );
}

// ─── Config modal ────────────────────────────────────────────

function ConfigModal({ visible, config, buildingId, onClose, onSaved }: {
  visible: boolean; config: FinConfig | null; buildingId: string; onClose: () => void; onSaved: () => void;
}) {
  const sheetKb = useSheetKeyboard();
  const [fee, setFee] = useState('');
  const [grace, setGrace] = useState('');
  const [latePct, setLatePct] = useState('');
  const [bank, setBank] = useState('');
  const [clabe, setClabe] = useState('');
  const [holder, setHolder] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (visible && config) {
      setFee(String(config.monthlyFee));
      setGrace(String(config.gracePeriodDays));
      setLatePct(String(config.lateFeePercent));
      setBank(config.bankName ?? '');
      setClabe(config.bankClabe ?? '');
      setHolder(config.bankHolder ?? '');
    } else if (visible) {
      setFee(''); setGrace('10'); setLatePct('5'); setBank(''); setClabe(''); setHolder('');
    }
  }, [visible, config]);

  const save = async () => {
    const monthlyFee = parseFloat(fee);
    const gracePeriodDays = parseInt(grace, 10);
    const lateFeePercent = parseFloat(latePct);
    if (isNaN(monthlyFee) || monthlyFee <= 0) { Alert.alert('Error', 'Ingresa una cuota mensual válida'); return; }
    if (isNaN(gracePeriodDays) || gracePeriodDays < 0) { Alert.alert('Error', 'Días de gracia inválidos'); return; }
    if (isNaN(lateFeePercent) || lateFeePercent < 0) { Alert.alert('Error', 'Porcentaje de recargo inválido'); return; }

    setSaving(true);
    try {
      await client.graphql({
        query: setFinanceConfig,
        variables: {
          input: {
            buildingId,
            monthlyFee,
            gracePeriodDays,
            lateFeePercent,
            bankName: bank || undefined,
            bankClabe: clabe || undefined,
            bankHolder: holder || undefined,
          },
        },
      });
      Alert.alert('Guardado', 'Configuración financiera actualizada.');
      onSaved();
    } catch (e) {
      const msg = (e as any)?.errors?.[0]?.message ?? 'No se pudo guardar';
      Alert.alert('Error', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={s.modalBg}>
        <View style={[s.sheet, sheetKb.sheetStyle]}>
          <View style={s.sheetHead}>
            <Text style={s.sheetTitle}>Configuración financiera</Text>
            <TouchableOpacity onPress={onClose}><Feather name="x" size={24} color={colors.gray500} /></TouchableOpacity>
          </View>
          <KeyboardAwareScrollView keyboardPadding={false} style={{ maxHeight: sheetKb.maxHeight(460) }}>
            <Field label="Cuota mensual ($)" value={fee} onChangeText={setFee} keyboardType="decimal-pad" />
            <Field label="Días de gracia" value={grace} onChangeText={setGrace} keyboardType="number-pad" />
            <Field label="Recargo por mora (%)" value={latePct} onChangeText={setLatePct} keyboardType="decimal-pad" />
            <Field label="Banco (opcional)" value={bank} onChangeText={setBank} />
            <Field label="CLABE (opcional)" value={clabe} onChangeText={setClabe} keyboardType="number-pad" />
            <Field label="Titular (opcional)" value={holder} onChangeText={setHolder} />

            <TouchableOpacity style={s.saveBtn} onPress={save} disabled={saving}>
              {saving ? <ActivityIndicator color={colors.white} /> : <Text style={s.saveBtnText}>Guardar</Text>}
            </TouchableOpacity>
          </KeyboardAwareScrollView>
        </View>
      </View>
    </Modal>
  );
}

// ─── Payment modal ───────────────────────────────────────────

function PaymentModal({ visible, charge, buildingId, adminEmail, onClose, onSaved }: {
  visible: boolean; charge: Charge | null; buildingId: string; adminEmail: string;
  onClose: () => void; onSaved: () => void;
}) {
  const sheetKb = useSheetKeyboard();
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<typeof METHODS[number]>('SPEI');
  const [speiRef, setSpeiRef] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (visible && charge) {
      const remaining = charge.totalDue - (charge.paidAmount ?? 0);
      setAmount(String(remaining > 0 ? remaining : charge.totalDue));
      setMethod('SPEI');
      setSpeiRef('');
      setNotes('');
    }
  }, [visible, charge]);

  const save = async () => {
    if (!charge) return;
    const amt = parseFloat(amount);
    if (isNaN(amt) || amt <= 0) { Alert.alert('Error', 'Monto inválido'); return; }

    setSaving(true);
    try {
      await client.graphql({
        query: registerPayment,
        variables: {
          input: {
            buildingId,
            unitId: charge.unitId,
            chargeId: charge.id,
            amount: amt,
            method,
            speiReference: speiRef || undefined,
            notes: notes || undefined,
          },
        },
      });
      Alert.alert('Pago registrado', `${fmt(amt)} registrado para ${charge.towerName} ${charge.unitNumber}.`);
      onSaved();
    } catch (e) {
      const msg = (e as any)?.errors?.[0]?.message ?? 'No se pudo registrar el pago';
      Alert.alert('Error', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={s.modalBg}>
        <View style={[s.sheet, sheetKb.sheetStyle]}>
          <View style={s.sheetHead}>
            <Text style={s.sheetTitle}>Registrar pago</Text>
            <TouchableOpacity onPress={onClose}><Feather name="x" size={24} color={colors.gray500} /></TouchableOpacity>
          </View>
          {charge && (
            <KeyboardAwareScrollView keyboardPadding={false} style={{ maxHeight: sheetKb.maxHeight(420) }}>
              <Text style={s.payLabel}>
                {charge.towerName} {charge.unitNumber} — {charge.residentName}
              </Text>
              <Text style={s.payMeta}>Cargo: {charge.description} · Total: {fmt(charge.totalDue)}</Text>

              <Field label="Monto ($)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />

              <Text style={s.fieldLabel}>Método de pago</Text>
              <View style={s.methodRow}>
                {METHODS.map((m) => (
                  <TouchableOpacity
                    key={m}
                    style={[s.methodChip, method === m && s.methodChipSel]}
                    onPress={() => setMethod(m)}
                  >
                    <Text style={[s.methodText, method === m && s.methodTextSel]}>{methodLabel[m]}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              {method === 'SPEI' && <Field label="Referencia SPEI" value={speiRef} onChangeText={setSpeiRef} />}
              <Field label="Notas (opcional)" value={notes} onChangeText={setNotes} />

              <TouchableOpacity style={s.saveBtn} onPress={save} disabled={saving}>
                {saving ? <ActivityIndicator color={colors.white} /> : <Text style={s.saveBtnText}>Registrar pago</Text>}
              </TouchableOpacity>
            </KeyboardAwareScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

// ─── Shared components ───────────────────────────────────────

function Field({ label, value, onChangeText, keyboardType }: {
  label: string; value: string; onChangeText: (t: string) => void; keyboardType?: string;
}) {
  return (
    <View style={{ marginBottom: spacing.md }}>
      <Text style={s.fieldLabel}>{label}</Text>
      <TextInput
        style={s.input}
        value={value}
        onChangeText={onChangeText}
        keyboardType={keyboardType as any}
        placeholderTextColor={colors.gray400}
      />
    </View>
  );
}

function EmptyState({ icon, title, text }: { icon: string; title: string; text: string }) {
  return (
    <View style={s.center}>
      <Feather name={icon as any} size={48} color={colors.gray400} style={{ marginBottom: spacing.md }} />
      <Text style={s.emptyTitle}>{title}</Text>
      <Text style={s.emptyText}>{text}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray50 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  centerContent: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  list: { padding: spacing.md, gap: spacing.sm, paddingBottom: 140 },
  tabs: { flexDirection: 'row', backgroundColor: colors.white, borderBottomWidth: 1, borderBottomColor: colors.gray200 },
  tab: { flex: 1, paddingVertical: 13, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: colors.primary },
  tabText: { fontSize: fontSize.base, color: colors.gray500, fontWeight: '500' },
  tabTextActive: { color: colors.primary, fontWeight: '700' },
  periodTitle: { fontSize: fontSize.lg, fontWeight: '800', color: colors.gray900 },
  // stats
  statsRow: { flexDirection: 'row', gap: spacing.sm },
  stat: {
    flex: 1, backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  statLabel: { fontSize: fontSize.xs, color: colors.gray500, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 },
  statValue: { fontSize: fontSize.xl, fontWeight: '800' },
  noSummary: { alignItems: 'center', paddingVertical: spacing.xl },
  noSummaryText: { color: colors.gray500, marginTop: spacing.sm, textAlign: 'center', fontSize: fontSize.base },
  // config card
  configCard: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  configHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.sm },
  configTitle: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  configLine: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 3 },
  // actions
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  actionBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: colors.white, borderRadius: radius.md, paddingVertical: 12, paddingHorizontal: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  actionLabel: { fontSize: fontSize.base, fontWeight: '600' },
  // cards
  card: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  cardRow: { flexDirection: 'row', alignItems: 'center' },
  cardName: { fontSize: fontSize.base, fontWeight: '700', color: colors.gray900 },
  cardMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.full },
  badgeText: { fontSize: fontSize.xs, fontWeight: '700' },
  balAmount: { fontSize: fontSize.md, fontWeight: '800' },
  payBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: colors.primary, borderRadius: radius.sm, paddingVertical: 10, marginTop: spacing.sm,
  },
  payBtnText: { color: colors.white, fontWeight: '700', fontSize: fontSize.base },
  // modals
  modalBg: { flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: spacing.lg, paddingBottom: spacing.xxl },
  sheetHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.md },
  sheetTitle: { fontSize: fontSize.lg, fontWeight: '800', color: colors.gray900 },
  // payment
  payLabel: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900, marginBottom: 2 },
  payMeta: { fontSize: fontSize.sm, color: colors.gray500, marginBottom: spacing.md },
  methodRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: spacing.md },
  methodChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.full, borderWidth: 1, borderColor: colors.gray200 },
  methodChipSel: { backgroundColor: colors.primary, borderColor: colors.primary },
  methodText: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray600 },
  methodTextSel: { color: colors.white },
  // form
  fieldLabel: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginBottom: 6 },
  input: {
    borderWidth: 1, borderColor: colors.gray200, borderRadius: radius.sm,
    paddingHorizontal: spacing.md, paddingVertical: 12, fontSize: fontSize.base, color: colors.gray900,
  },
  saveBtn: {
    backgroundColor: colors.primary, borderRadius: radius.sm, paddingVertical: 14,
    alignItems: 'center', marginTop: spacing.md, marginBottom: spacing.md,
  },
  saveBtnText: { color: colors.white, fontSize: fontSize.md, fontWeight: '700' },
  emptyTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.gray700, marginBottom: spacing.sm },
  emptyText: { fontSize: fontSize.base, color: colors.gray500, textAlign: 'center' },
});
