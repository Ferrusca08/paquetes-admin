/**
 * Administración — Finanzas.
 *   Resumen: collection of the month, generate fees, apply late fees.
 *   Cargos: every charge of the month; tap one to change its status
 *           (en tiempo, vencido, pagado, condonado).
 *   Saldos: standing per unit (al corriente / en tiempo / con adeudo / a favor).
 *   Comprobantes: payment receipts sent by residents, approve or reject.
 *   Export: CSV of charges, payments or balances through the share sheet.
 */
import { ReactNode, useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { View, Text, StyleSheet, RefreshControl, Alert, Image, Pressable, TextInput, ScrollView } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import {
  adminApplyLateFees,
  adminFinanceConfig,
  adminFinanceSummary,
  adminGenerateMonthlyCharges,
  adminListBalances,
  adminListCharges,
  adminListReceipts,
  adminReviewReceipt,
  adminSetChargeStatus,
} from '../../../lib/graphql/admin';
import { shareFinanceCsv, ExportKind, ExportRange } from '../../../lib/financeExport';
import { colors, spacing, fontSize, radius, fonts } from '../../../lib/theme';
import {
  Badge,
  Button,
  Card,
  Chip,
  EmptyState,
  FadeIn,
  IconButton,
  PageHeader,
  PressableScale,
  SectionHeader,
  Segmented,
  SkeletonList,
  haptic,
  useTabBarSpace,
} from '../../../components/ui';
import { NO_WHY, RejectForm, whyReady, type Why } from '../../../components/admin/RejectForm';
import { PhotoThumbs } from '../../../components/PhotoStrip';
import {
  BuildingGate,
  BuildingSwitcher,
  CHARGE_STATUS,
  PAY_METHOD,
  STANDING,
  Sheet,
  adminClient,
  chargeView,
  currentPeriod,
  errMsg,
  money,
  periodLabel,
  shiftPeriod,
  shortDate,
  useAdminBuilding,
} from '../../../components/admin/kit';

type Tab = 'summary' | 'charges' | 'balances' | 'receipts';
type Config = { monthlyFee: number; gracePeriodDays: number; lateFeePercent: number };
type Summary = {
  totalCharged: number;
  totalCollected: number;
  totalPending: number;
  totalOverdue: number;
  totalWaived: number | null;
  unitsTotal: number;
  unitsPaid: number;
  unitsOverdue: number;
};
export type Charge = {
  /** Debt from the previous system: never gets an automatic late fee. */
  openingBalance?: boolean | null;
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
  paidAt: string | null;
  waivedAmount: number | null;
  statusNote: string | null;
  statusChangedAt: string | null;
  daysOverdue: number | null;
};
type Balance = {
  unitId: string;
  towerName: string | null;
  unitNumber: string | null;
  residentName: string | null;
  balance: number;
  standing: string | null;
  overdueAmount: number | null;
  openCharges: number | null;
  lastPaymentAt: string | null;
};
type Receipt = {
  id: string;
  residentName: string | null;
  towerName: string | null;
  unitNumber: string | null;
  amount: number;
  paidDate: string;
  method: string;
  notes: string | null;
  status: string;
  imageUrl: string;
  createdAt: string;
};

const unitLabel = (x: { towerName: string | null; unitNumber: string | null }) =>
  [x.towerName, x.unitNumber && `Depto ${x.unitNumber}`].filter(Boolean).join(' · ') || 'Unidad';
const remaining = (c: Charge) => (c.status === 'WAIVED' ? 0 : Math.max(0, Math.round((c.totalDue - (c.paidAmount ?? 0)) * 100) / 100));
const byUnit = (a: { towerName: string | null; unitNumber: string | null }, b: { towerName: string | null; unitNumber: string | null }) =>
  `${a.towerName ?? ''} ${a.unitNumber ?? ''}`.localeCompare(`${b.towerName ?? ''} ${b.unitNumber ?? ''}`, 'es', { numeric: true });

export default function AdminFinance() {
  return (
    <BuildingGate>
      <Finance />
    </BuildingGate>
  );
}

function Finance() {
  const { buildingId, building } = useAdminBuilding();
  const params = useLocalSearchParams<{ tab?: string }>();
  const bottom = useTabBarSpace();
  const [tab, setTab] = useState<Tab>('summary');
  const [period, setPeriod] = useState(currentPeriod);
  const [config, setConfig] = useState<Config | null | undefined>(undefined);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [charges, setCharges] = useState<Charge[] | null>(null);
  const [balances, setBalances] = useState<Balance[] | null>(null);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [editing, setEditing] = useState<Charge | null>(null);
  const [reviewing, setReviewing] = useState<Receipt | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);

  useEffect(() => {
    if (params.tab === 'charges' || params.tab === 'balances' || params.tab === 'receipts' || params.tab === 'summary') setTab(params.tab);
  }, [params.tab]);

  const q = useCallback(
    (query: string, variables: Record<string, unknown>) => (adminClient.graphql({ query, variables }) as Promise<{ data: any }>).then((r) => r.data),
    [],
  );

  // Moving fast between months or buildings: only the last request counts.
  const asked = useRef(0);
  const [failed, setFailed] = useState(false);
  const loadPeriod = useCallback(async () => {
    if (!buildingId) return;
    const mine = ++asked.current;
    const [s, c] = await Promise.allSettled([
      q(adminFinanceSummary, { buildingId, period }),
      (async () => {
        const all: Charge[] = [];
        let nextToken: string | null = null;
        do {
          const d = await q(adminListCharges, { buildingId, period, limit: 500, nextToken });
          all.push(...d.listCharges.items);
          nextToken = d.listCharges.nextToken;
        } while (nextToken);
        return all;
      })(),
    ]);
    if (mine !== asked.current) return;
    // An error must not look like "no fees this month".
    setFailed(c.status === 'rejected');
    setSummary(s.status === 'fulfilled' ? s.value.getFinanceSummary : null);
    setCharges(c.status === 'fulfilled' ? c.value.sort(byUnit) : []);
  }, [buildingId, period, q]);

  const loadRest = useCallback(async () => {
    if (!buildingId) return;
    const [cfg, b, r] = await Promise.allSettled([
      q(adminFinanceConfig, { buildingId }),
      q(adminListBalances, { buildingId }),
      q(adminListReceipts, { buildingId, status: 'PENDING' }),
    ]);
    if (cfg.status === 'fulfilled') setConfig(cfg.value.getFinanceConfig);
    else setFailed(true);
    setBalances(b.status === 'fulfilled' ? b.value.listBalances.items : []);
    setReceipts(r.status === 'fulfilled' ? r.value.listPaymentReceipts.items : []);
  }, [buildingId, q]);

  useFocusEffect(useCallback(() => { loadRest(); }, [loadRest]));
  useFocusEffect(useCallback(() => { setCharges(null); loadPeriod(); }, [loadPeriod]));

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([loadPeriod(), loadRest()]);
    setRefreshing(false);
  };

  const onChargeSaved = (c: Charge) => {
    setCharges((list) => list?.map((x) => (x.id === c.id ? c : x)) ?? list);
    setEditing(null);
    loadRest();
    q(adminFinanceSummary, { buildingId, period }).then((d) => setSummary(d.getFinanceSummary)).catch(() => undefined);
  };

  const applyLate = () => {
    if (!buildingId || !config) return;
    Alert.alert(
      'Aplicar recargos',
      `Se suma un ${config.lateFeePercent}% a cada cargo sin pagar con más de ${config.gracePeriodDays} días de vencido. Los cargos que ya tienen recargo no cambian.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Aplicar',
          onPress: async () => {
            try {
              const d = await q(adminApplyLateFees, { buildingId });
              haptic('success');
              Alert.alert('Listo', d.applyLateFees ? `Recargo aplicado a ${d.applyLateFees} cargo${d.applyLateFees === 1 ? '' : 's'}.` : 'No había cargos vencidos sin recargo.');
              onRefresh();
            } catch (e) {
              Alert.alert('No se pudieron aplicar', errMsg(e));
            }
          },
        },
      ],
    );
  };

  const pendingReceipts = receipts?.length ?? 0;

  return (
    <View style={styles.flex}>
      <PageHeader
        title="Finanzas"
        subtitle={building?.name}
        right={<IconButton icon="share" label="Exportar datos financieros" onPress={() => setExportOpen(true)} />}
      />
      <View style={styles.seg}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'summary', label: 'Resumen' },
            { value: 'charges', label: 'Cargos' },
            { value: 'balances', label: 'Saldos' },
            { value: 'receipts', label: 'Pagos', count: pendingReceipts || undefined },
          ]}
        />
      </View>

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: bottom, gap: spacing.sm }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
        showsVerticalScrollIndicator={false}
      >
        {(tab === 'summary' || tab === 'charges') && <PeriodStepper period={period} onChange={setPeriod} />}

        {failed && (tab === 'summary' || tab === 'charges') ? (
          <EmptyState icon="wifi-off" title="No pudimos cargar las finanzas" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={onRefresh} />
        ) : tab === 'summary' ? (
          <SummaryTab
            summary={summary}
            config={config}
            charges={charges}
            period={period}
            onGenerate={() => setGenerateOpen(true)}
            onApplyLate={applyLate}
            onShowCharges={() => setTab('charges')}
          />
        ) : tab === 'charges' ? (
          <ChargesTab charges={charges} onOpen={setEditing} onGenerate={() => setGenerateOpen(true)} />
        ) : tab === 'balances' ? (
          <BalancesTab balances={balances} />
        ) : (
          <ReceiptsTab receipts={receipts} onOpen={setReviewing} />
        )}
      </ScrollView>

      <ChargeStatusSheet
        charge={editing}
        buildingId={buildingId!}
        config={config ?? null}
        onClose={() => setEditing(null)}
        onSaved={onChargeSaved}
      />
      <ReceiptSheet
        receipt={reviewing}
        buildingId={buildingId!}
        onClose={() => setReviewing(null)}
        onDone={() => {
          setReviewing(null);
          loadRest();
          loadPeriod();
        }}
      />
      <ExportSheet visible={exportOpen} buildingId={buildingId!} buildingName={building?.name ?? 'Edificio'} period={period} onClose={() => setExportOpen(false)} />
      <GenerateSheet
        visible={generateOpen}
        buildingId={buildingId!}
        period={period}
        config={config ?? null}
        onClose={() => setGenerateOpen(false)}
        onDone={() => {
          setGenerateOpen(false);
          onRefresh();
        }}
      />
    </View>
  );
}

// ─── Period stepper ──────────────────────────────────────────

function PeriodStepper({ period, onChange }: { period: string; onChange: (p: string) => void }) {
  const isCurrent = period === currentPeriod();
  return (
    <View style={styles.stepper}>
      <Pressable onPress={() => onChange(shiftPeriod(period, -1))} style={styles.stepBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel="Mes anterior">
        <Feather name="chevron-left" size={20} color={colors.text} />
      </Pressable>
      <View style={{ alignItems: 'center', flex: 1 }}>
        <Text style={styles.stepText} accessibilityRole="header">{periodLabel(period)}</Text>
        {!isCurrent ? (
          <Pressable onPress={() => onChange(currentPeriod())} hitSlop={8} accessibilityRole="button">
            <Text style={styles.stepToday}>Ir al mes actual</Text>
          </Pressable>
        ) : null}
      </View>
      <Pressable onPress={() => onChange(shiftPeriod(period, 1))} style={styles.stepBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel="Mes siguiente">
        <Feather name="chevron-right" size={20} color={colors.text} />
      </Pressable>
    </View>
  );
}

// ─── Resumen ─────────────────────────────────────────────────

function SummaryTab({
  summary,
  config,
  charges,
  period,
  onGenerate,
  onApplyLate,
  onShowCharges,
}: {
  summary: Summary | null;
  config: Config | null | undefined;
  charges: Charge[] | null;
  period: string;
  onGenerate: () => void;
  onApplyLate: () => void;
  onShowCharges: () => void;
}) {
  if (charges === null || config === undefined) return <SkeletonList rows={3} />;
  if (config === null) {
    return (
      <EmptyState
        icon="settings"
        title="Finanzas sin configurar"
        text="En el panel web, entra a Finanzas → Cuotas y define la cuota, los días de gracia y los datos del banco."
      />
    );
  }
  const lateWithoutFee = charges.filter((c) => chargeBucket(c) === 'LATE' && !(c.lateFee ?? 0) && !c.openingBalance);
  const s = summary;
  return (
    <>
      {!charges.length ? (
        <Card>
          <Text style={styles.cardTitle}>Sin cuotas en {periodLabel(period)}</Text>
          <Text style={styles.muted}>
            Genera la cuota de cada departamento (general: {money(config.monthlyFee)}). Los residentes con app la verán en su estado de cuenta.
          </Text>
          <Button title={`Generar cuotas de ${periodLabel(period)}`} icon="plus" onPress={onGenerate} style={{ marginTop: spacing.md }} />
        </Card>
      ) : s ? (
        <>
          <View style={styles.kpiGrid}>
            <KpiCard label="Cobrado" value={money(s.totalCollected)} icon="check-circle" color="#0B6B36" bg={colors.successLight} />
            <KpiCard label="Por cobrar" value={money(s.totalPending)} icon="clock" color={colors.primaryDark} bg={colors.primaryLight} />
            <KpiCard label="Vencido" value={money(s.totalOverdue)} icon="alert-circle" color="#C4262B" bg={colors.errorLight} />
            <KpiCard label="Condonado" value={money(s.totalWaived ?? 0)} icon="slash" color={colors.gray600} bg={colors.gray100} />
          </View>
          <Card>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Departamentos al día</Text>
              <Text style={styles.big}>{s.unitsPaid}/{s.unitsTotal}</Text>
            </View>
            <Text style={styles.muted}>
              Cuota general {money(config.monthlyFee)} · {config.gracePeriodDays} días de gracia · recargo {config.lateFeePercent}%
            </Text>
            <Button title="Ver cargos del mes" variant="secondary" icon="list" size="md" onPress={onShowCharges} style={{ marginTop: spacing.md }} />
          </Card>
          {lateWithoutFee.length > 0 ? (
            <Card>
              <View style={styles.rowStart}>
                <Feather name="alert-triangle" size={18} color={colors.warning} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardTitle}>{lateWithoutFee.length === 1 ? '1 cargo vencido' : `${lateWithoutFee.length} cargos vencidos`} sin recargo</Text>
                  <Text style={styles.muted}>Pasaron la fecha límite más los {config.gracePeriodDays} días de gracia.</Text>
                </View>
              </View>
              <Button title={`Aplicar recargo del ${config.lateFeePercent}%`} variant="ghost" icon="percent" size="md" onPress={onApplyLate} style={{ marginTop: spacing.md }} />
            </Card>
          ) : null}
        </>
      ) : (
        <EmptyState icon="wifi-off" title="No se pudo cargar el resumen" text="Desliza hacia abajo para reintentar." />
      )}
    </>
  );
}

function KpiCard({ label, value, icon, color, bg }: { label: string; value: string; icon: keyof typeof Feather.glyphMap; color: string; bg: string }) {
  return (
    <View style={styles.kpiCard}>
      <View style={[styles.kpiIcon, { backgroundColor: bg }]}>
        <Feather name={icon} size={15} color={color} />
      </View>
      <Text style={styles.kpiLabel} numberOfLines={1}>{label}</Text>
      <Text style={[styles.kpiValue, { color }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
    </View>
  );
}

// ─── Cargos ──────────────────────────────────────────────────

const CHARGE_FILTERS = [
  { key: 'ALL', label: 'Todos' },
  { key: 'ONTIME', label: 'En tiempo' },
  { key: 'LATE', label: 'Vencidos' },
  { key: 'PAID', label: 'Pagados' },
  { key: 'WAIVED', label: 'Condonados' },
] as const;
type ChargeFilter = (typeof CHARGE_FILTERS)[number]['key'];

const chargeBucket = (c: Charge): ChargeFilter => {
  if (c.status === 'PAID') return 'PAID';
  if (c.status === 'WAIVED') return 'WAIVED';
  if (c.status === 'OVERDUE' || (c.daysOverdue ?? 0) > 0) return 'LATE';
  return 'ONTIME';
};

function ChargesTab({ charges, onOpen, onGenerate }: { charges: Charge[] | null; onOpen: (c: Charge) => void; onGenerate: () => void }) {
  const [filter, setFilter] = useState<ChargeFilter>('ALL');
  const [search, setSearch] = useState('');
  if (charges === null) return <SkeletonList rows={5} />;
  if (!charges.length) {
    return <EmptyState icon="file-text" title="Sin cargos este mes" text="Genera las cuotas del mes para empezar a cobrar." action="Generar cuotas" onAction={onGenerate} />;
  }
  const term = search.trim().toLowerCase();
  const list = charges.filter(
    (c) =>
      (filter === 'ALL' || chargeBucket(c) === filter) &&
      (!term || `${c.residentName ?? ''} ${c.towerName ?? ''} ${c.unitNumber ?? ''} ${c.description}`.toLowerCase().includes(term)),
  );
  return (
    <>
      <View style={styles.search}>
        <Feather name="search" size={16} color={colors.gray400} />
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="Buscar depto o residente"
          placeholderTextColor={colors.gray400}
          style={styles.searchInput}
          accessibilityLabel="Buscar cargo por departamento o residente"
          returnKeyType="search"
        />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
        {CHARGE_FILTERS.map((f) => {
          const n = f.key === 'ALL' ? charges.length : charges.filter((c) => chargeBucket(c) === f.key).length;
          return <Chip key={f.key} label={`${f.label} ${n}`} selected={filter === f.key} onPress={() => setFilter(f.key)} />;
        })}
      </ScrollView>
      <Text style={styles.hint}>Toca un cargo para cambiar su estatus.</Text>
      {list.length ? (
        <View style={styles.listCard}>
          {list.map((c, i) => {
            const v = chargeView(c);
            const owe = remaining(c);
            return (
              <PressableScale
                key={c.id}
                onPress={() => onOpen(c)}
                scaleTo={0.985}
                style={[styles.chargeRow, i > 0 && styles.divider]}
                accessibilityRole="button"
                accessibilityLabel={`${unitLabel(c)}, ${c.residentName ?? ''}. ${v.label}. ${owe ? `Debe ${money(owe)}` : 'Sin saldo'}. Cambiar estatus`}
              >
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.rowTitle} numberOfLines={1}>{unitLabel(c)}</Text>
                  <Text style={styles.rowSub} numberOfLines={1}>
                    {c.residentName ?? 'Sin residente'}{c.type !== 'MONTHLY' ? ` · ${c.description}` : ''}
                  </Text>
                  {(c.daysOverdue ?? 0) > 0 ? <Text style={styles.lateText}>{c.daysOverdue} días de atraso</Text> : null}
                </View>
                <View style={{ alignItems: 'flex-end', gap: 4 }}>
                  <Text style={[styles.amount, owe === 0 && { color: colors.textMuted }]}>{money(owe || c.totalDue)}</Text>
                  <Badge label={v.label} color={v.color} bg={v.bg} />
                </View>
              </PressableScale>
            );
          })}
        </View>
      ) : (
        <EmptyState icon="filter" title="Sin resultados" text="Prueba con otro filtro o búsqueda." />
      )}
    </>
  );
}

// ─── Cambio de estatus ───────────────────────────────────────

const TARGETS = [
  { status: 'PENDING', title: 'En tiempo', text: 'Sigue pendiente, sin atraso.' },
  { status: 'OVERDUE', title: 'Vencido', text: 'Pasó la fecha límite.' },
  { status: 'PAID', title: 'Pagado', text: 'Registra un pago por lo que falta.' },
  { status: 'WAIVED', title: 'Condonado', text: 'Se perdona lo que falta.' },
] as const;
const METHODS = ['CASH', 'SPEI', 'DEPOSIT', 'CHECK', 'OTHER'] as const;

function ChargeStatusSheet({
  charge,
  buildingId,
  config,
  onClose,
  onSaved,
}: {
  charge: Charge | null;
  buildingId: string;
  config: Config | null;
  onClose: () => void;
  onSaved: (c: Charge) => void;
}) {
  const [target, setTarget] = useState<string>('PENDING');
  const [note, setNote] = useState('');
  const [method, setMethod] = useState<string>('CASH');
  const [removeFee, setRemoveFee] = useState(false);
  const [addFee, setAddFee] = useState(false);
  const [extendDays, setExtendDays] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  // What the admin sees now: a late pending charge reads as "Vencido".
  const shown = !charge ? 'PENDING'
    : charge.status === 'PARTIAL' ? ((charge.daysOverdue ?? 0) > 0 ? 'OVERDUE' : 'PENDING')
    : charge.status === 'PENDING' && (charge.daysOverdue ?? 0) > 0 ? 'OVERDUE'
    : charge.status;

  useEffect(() => {
    if (!charge) return;
    setTarget(shown);
    setNote('');
    setMethod('CASH');
    setRemoveFee(false);
    setAddFee(false);
    setExtendDays(null);
  }, [charge]);

  if (!charge) return <Sheet visible={false} title="" onClose={onClose}>{null}</Sheet>;

  const owe = remaining(charge);
  const fee = charge.lateFee ?? 0;
  const isLate = (charge.daysOverdue ?? 0) > 0;
  // "En tiempo" on a late charge needs a new due date (prórroga).
  const needsNewDate = target === 'PENDING' && isLate;
  const newDueDate = extendDays
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date(Date.now() + extendDays * 86_400_000))
    : null;
  const unchanged =
    (target === shown && !(removeFee && fee > 0) && !(target === 'OVERDUE' && !fee && addFee) && !newDueDate) ||
    (needsNewDate && !newDueDate);
  const covered = owe <= 0 && charge.status !== 'WAIVED';
  // A fully paid charge can't go back to open or be forgiven.
  const disabledTargets = new Set<string>(covered ? ['PENDING', 'OVERDUE', 'WAIVED'] : []);
  const feePreview = config ? Math.round(charge.amount * config.lateFeePercent) / 100 : 0;
  // Leaving "condonado" makes the forgiven amount owed again.
  const owedIfReopened = charge.status === 'WAIVED' ? charge.waivedAmount ?? 0 : owe;
  const payAmount = Math.max(0, Math.round((owedIfReopened - (removeFee ? fee : 0)) * 100) / 100);

  const save = async () => {
    if (target === 'WAIVED' && !note.trim()) {
      Alert.alert('Falta el motivo', 'Escribe por qué se condona este cargo. Queda registrado.');
      return;
    }
    setSaving(true);
    try {
      const r = (await adminClient.graphql({
        query: adminSetChargeStatus,
        variables: {
          input: {
            buildingId,
            chargeId: charge.id,
            status: target,
            note: note.trim() || null,
            method: target === 'PAID' ? method : null,
            removeLateFee: target !== 'OVERDUE' && removeFee ? true : null,
            applyLateFee: target === 'OVERDUE' && !fee && addFee ? true : null,
            dueDate: target === 'PENDING' && newDueDate ? newDueDate : null,
          },
        },
      })) as { data: { setChargeStatus: Charge } };
      haptic('success');
      onSaved(r.data.setChargeStatus);
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo cambiar el estatus', errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const v = chargeView(charge);
  return (
    <Sheet
      visible
      title={unitLabel(charge)}
      subtitle={`${charge.residentName ?? 'Sin residente'} · ${charge.description}`}
      onClose={onClose}
      maxHeight={560}
      footer={
        <Button
          title={target === 'PAID' && payAmount > 0 ? `Registrar pago de ${money(payAmount)}` : 'Guardar estatus'}
          icon="check"
          onPress={save}
          loading={saving}
          disabled={unchanged}
        />
      }
    >
      <View style={styles.detailBox}>
        <Detail label="Estatus actual" value={<Badge label={v.label} color={v.color} bg={v.bg} />} />
        <Detail label="Total" value={money(charge.totalDue)} />
        {fee ? <Detail label="Incluye recargo" value={money(fee)} /> : null}
        <Detail label="Pagado" value={money(charge.paidAmount ?? 0)} />
        {charge.status === 'WAIVED' ? <Detail label="Condonado" value={money(charge.waivedAmount ?? 0)} /> : <Detail label="Falta" value={money(owe)} strong />}
        <Detail label="Vence" value={`${shortDate(charge.dueDate)}${(charge.daysOverdue ?? 0) > 0 ? ` · ${charge.daysOverdue} días de atraso` : ''}`} />
        {charge.statusNote ? <Detail label="Última nota" value={charge.statusNote} /> : null}
      </View>

      <Text style={styles.label}>Cambiar a</Text>
      <View style={styles.targetGrid}>
        {TARGETS.map((t) => {
          const on = target === t.status;
          const off = disabledTargets.has(t.status);
          const cfg = CHARGE_STATUS[t.status];
          return (
            <Pressable
              key={t.status}
              onPress={() => { if (!off) { haptic('select'); setTarget(t.status); } }}
              disabled={off}
              style={[styles.target, on && { borderColor: cfg.color, backgroundColor: cfg.bg }, off && { opacity: 0.4 }]}
              accessibilityRole="radio"
              accessibilityState={{ checked: on, disabled: off }}
              accessibilityLabel={`${t.title}. ${t.text}`}
            >
              <Feather name={cfg.icon} size={16} color={on ? cfg.color : colors.gray500} />
              <Text style={[styles.targetTitle, on && { color: cfg.color }]}>{t.title}</Text>
              <Text style={styles.targetText}>{t.text}</Text>
            </Pressable>
          );
        })}
      </View>

      {target === 'PENDING' && (isLate || charge.status !== 'PENDING') ? (
        <>
          <Text style={styles.label}>{isLate ? 'Nueva fecha límite (prórroga)' : 'Nueva fecha límite (opcional)'}</Text>
          <View style={styles.chipsWrap}>
            {[3, 7, 15, 30].map((d) => (
              <Chip key={d} label={`${d} días`} selected={extendDays === d} onPress={() => setExtendDays(extendDays === d ? null : d)} />
            ))}
          </View>
          {newDueDate ? <Text style={styles.hint}>Vencerá el {shortDate(newDueDate)}, más los días de gracia.</Text> : null}
        </>
      ) : null}
      {target === 'OVERDUE' && !fee && config ? (
        <Toggle value={addFee} onChange={setAddFee} label={`Aplicar recargo del ${config.lateFeePercent}% (${money(feePreview)})`} />
      ) : null}
      {target !== 'OVERDUE' && fee > 0 ? <Toggle value={removeFee} onChange={setRemoveFee} label={`Quitar el recargo de ${money(fee)}`} /> : null}

      {target === 'PAID' && payAmount > 0 ? (
        <>
          <Text style={styles.label}>Forma de pago</Text>
          <View style={styles.chipsWrap}>
            {METHODS.map((m) => <Chip key={m} label={PAY_METHOD[m]} selected={method === m} onPress={() => setMethod(m)} />)}
          </View>
        </>
      ) : null}

      <Text style={styles.label}>{target === 'WAIVED' ? 'Motivo (obligatorio)' : 'Nota (opcional)'}</Text>
      <TextInput
        value={note}
        onChangeText={setNote}
        placeholder={target === 'WAIVED' ? 'Ej. Acuerdo de asamblea del 12 de diciembre' : 'Ej. Pagó en efectivo en la administración'}
        placeholderTextColor={colors.gray400}
        style={styles.input}
        maxLength={300}
        multiline
        accessibilityLabel={target === 'WAIVED' ? 'Motivo de la condonación' : 'Nota del cambio de estatus'}
      />
    </Sheet>
  );
}

function Detail({ label, value, strong }: { label: string; value: ReactNode; strong?: boolean }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      {typeof value === 'string' ? <Text style={[styles.detailValue, strong && { fontWeight: '800', color: colors.text }]} numberOfLines={2}>{value}</Text> : value}
    </View>
  );
}

function Toggle({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <Pressable
      onPress={() => { haptic('select'); onChange(!value); }}
      style={styles.toggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: value }}
      accessibilityLabel={label}
    >
      <View style={[styles.check, value && styles.checkOn]}>{value ? <Feather name="check" size={14} color={colors.white} /> : null}</View>
      <Text style={styles.toggleText}>{label}</Text>
    </Pressable>
  );
}

// ─── Saldos ──────────────────────────────────────────────────

const STANDING_FILTERS = ['ALL', 'CON_ADEUDO', 'EN_TIEMPO', 'AL_CORRIENTE', 'A_FAVOR'] as const;

function BalancesTab({ balances }: { balances: Balance[] | null }) {
  const [filter, setFilter] = useState<(typeof STANDING_FILTERS)[number]>('ALL');
  const sorted = useMemo(() => [...(balances ?? [])].sort((a, b) => b.balance - a.balance || byUnit(a, b)), [balances]);
  if (balances === null) return <SkeletonList rows={5} />;
  if (!balances.length) return <EmptyState icon="users" title="Sin saldos todavía" text="Los saldos aparecen cuando generas cargos." />;
  const owed = balances.filter((b) => b.balance > 0).reduce((a, b) => a + b.balance, 0);
  const overdue = balances.reduce((a, b) => a + (b.overdueAmount ?? 0), 0);
  const list = sorted.filter((b) => filter === 'ALL' || b.standing === filter);
  return (
    <>
      <View style={styles.kpiGrid}>
        <KpiCard label="Adeudo total" value={money(owed)} icon="trending-up" color={colors.primaryDark} bg={colors.primaryLight} />
        <KpiCard label="De eso, vencido" value={money(overdue)} icon="alert-circle" color="#C4262B" bg={colors.errorLight} />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
        {STANDING_FILTERS.map((k) => {
          const n = k === 'ALL' ? balances.length : balances.filter((b) => b.standing === k).length;
          return <Chip key={k} label={`${k === 'ALL' ? 'Todos' : STANDING[k].label} ${n}`} selected={filter === k} onPress={() => setFilter(k)} />;
        })}
      </ScrollView>
      <View style={styles.listCard}>
        {list.map((b, i) => {
          const st = STANDING[b.standing ?? 'AL_CORRIENTE'] ?? STANDING.AL_CORRIENTE;
          return (
            <View key={b.unitId} style={[styles.chargeRow, i > 0 && styles.divider]} accessible accessibilityLabel={`${unitLabel(b)}, ${b.residentName ?? ''}. ${st.label}. Saldo ${money(b.balance)}`}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.rowTitle} numberOfLines={1}>{unitLabel(b)}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>{b.residentName ?? 'Sin residente'}</Text>
                {(b.overdueAmount ?? 0) > 0 ? <Text style={styles.lateText}>{money(b.overdueAmount)} vencido</Text> : null}
              </View>
              <View style={{ alignItems: 'flex-end', gap: 4 }}>
                <Text style={[styles.amount, b.balance <= 0 && { color: colors.textMuted }]}>{money(Math.abs(b.balance))}</Text>
                <Badge label={st.label} color={st.color} bg={st.bg} />
              </View>
            </View>
          );
        })}
      </View>
    </>
  );
}

// ─── Comprobantes ────────────────────────────────────────────

function ReceiptsTab({ receipts, onOpen }: { receipts: Receipt[] | null; onOpen: (r: Receipt) => void }) {
  if (receipts === null) return <SkeletonList rows={3} />;
  if (!receipts.length) {
    return <EmptyState icon="check-circle" title="Nada por revisar" text="Cuando un residente envíe la foto de su transferencia o depósito, aparecerá aquí." />;
  }
  return (
    <>
      <SectionHeader title={`Comprobantes por revisar (${receipts.length})`} />
      <View style={{ gap: spacing.sm }}>
        {receipts.map((r, i) => (
          <FadeIn key={r.id} index={Math.min(i, 6)}>
            <PressableScale onPress={() => onOpen(r)} style={styles.receipt} accessibilityRole="button" accessibilityLabel={`Revisar comprobante de ${money(r.amount)} de ${r.residentName ?? 'residente'}`}>
              <Image source={{ uri: r.imageUrl }} style={styles.receiptImg} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.amountBig}>{money(r.amount)}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>{r.residentName ?? 'Residente'} · {unitLabel(r)}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>{PAY_METHOD[r.method] ?? r.method} · pagó el {shortDate(r.paidDate)}</Text>
              </View>
              <Feather name="chevron-right" size={18} color={colors.gray400} />
            </PressableScale>
          </FadeIn>
        ))}
      </View>
    </>
  );
}

function ReceiptSheet({ receipt, buildingId, onClose, onDone }: { receipt: Receipt | null; buildingId: string; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [why, setWhy] = useState<Why>(NO_WHY);
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  useEffect(() => {
    if (receipt) {
      setAmount(String(receipt.amount));
      setRejecting(false);
      setWhy(NO_WHY);
    }
  }, [receipt]);
  if (!receipt) return <Sheet visible={false} title="" onClose={onClose}>{null}</Sheet>;

  const send = async (approve: boolean) => {
    const value = Number(amount.replace(/[$,\s]/g, ''));
    if (approve && !(value > 0)) {
      Alert.alert('Monto no válido', 'Escribe el monto que vas a registrar.');
      return;
    }
    setBusy(approve ? 'approve' : 'reject');
    try {
      await adminClient.graphql({
        query: adminReviewReceipt,
        variables: { input: { buildingId, receiptId: receipt.id, approve, amount: approve ? Math.round(value * 100) / 100 : null, ...(approve ? {} : { note: why.reason, detail: why.detail.trim() }) } },
      });
      haptic('success');
      onDone();
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo guardar', errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet
      visible
      title={`Comprobante de ${money(receipt.amount)}`}
      subtitle={`${receipt.residentName ?? 'Residente'} · ${unitLabel(receipt)}`}
      onClose={onClose}
      maxHeight={540}
      footer={
        rejecting ? (
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            <Button title="Volver" variant="ghost" onPress={() => setRejecting(false)} disabled={!!busy} style={{ flex: 1 }} />
            <Button title="Rechazar" variant="danger" icon="x" onPress={() => send(false)} loading={busy === 'reject'} disabled={!!busy || !whyReady(why)} style={{ flex: 1.4 }} />
          </View>
        ) : <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Button title="Rechazar" variant="danger" icon="x" onPress={() => setRejecting(true)} disabled={!!busy} style={{ flex: 1 }} />
          <Button title="Aprobar" icon="check" onPress={() => send(true)} loading={busy === 'approve'} disabled={!!busy} style={{ flex: 1.4 }} />
        </View>
      }
    >
      {rejecting ? <RejectForm why={why} onChange={setWhy} hint="No se registra ningún pago y podrá mandar otro comprobante." /> : <>
      <PhotoThumbs urls={[receipt.imageUrl]} size={120} />
      <View style={[styles.detailBox, { marginTop: spacing.md }]}>
        <Detail label="Forma" value={PAY_METHOD[receipt.method] ?? receipt.method} />
        <Detail label="Fecha de pago" value={shortDate(receipt.paidDate)} />
        <Detail label="Enviado" value={shortDate(receipt.createdAt)} />
        {receipt.notes ? <Detail label="Nota del residente" value={receipt.notes} /> : null}
      </View>
      <Text style={styles.label}>Monto a registrar</Text>
      <TextInput value={amount} onChangeText={setAmount} keyboardType="decimal-pad" style={styles.input} accessibilityLabel="Monto a registrar" />
      <Text style={styles.hint}>Cubre primero el cargo más antiguo del departamento; lo que sobre pasa al siguiente o queda a favor.</Text>
      </>}
    </Sheet>
  );
}

// ─── Generar cuotas ──────────────────────────────────────────

function GenerateSheet({ visible, buildingId, period, config, onClose, onDone }: { visible: boolean; buildingId: string; period: string; config: Config | null; onClose: () => void; onDone: () => void }) {
  const [day, setDay] = useState(10);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = (await adminClient.graphql({
        query: adminGenerateMonthlyCharges,
        variables: { input: { buildingId, period, dueDate: `${period}-${String(day).padStart(2, '0')}` } },
      })) as { data: { generateMonthlyCharges: number } };
      haptic('success');
      const n = r.data.generateMonthlyCharges;
      Alert.alert('Cuotas generadas', n ? `${n === 1 ? 'Se creó 1 cuota' : `Se crearon ${n} cuotas`} de ${periodLabel(period)}.` : `Todos los departamentos ya tenían su cuota de ${periodLabel(period)}.`);
      onDone();
    } catch (e) {
      Alert.alert('No se pudieron generar', errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      visible={visible}
      title={`Generar cuotas de ${periodLabel(period)}`}
      subtitle={config ? `A cada departamento, su cuota (general: ${money(config.monthlyFee)}). Los que ya tienen su cuota no se duplican.` : undefined}
      onClose={onClose}
      footer={<Button title="Generar cuotas" icon="plus" onPress={run} loading={busy} disabled={!config} />}
    >
      <Text style={styles.label}>Fecha límite de pago</Text>
      <View style={styles.chipsWrap}>
        {[1, 5, 10, 15, 20].map((d) => (
          <Chip key={d} label={`Día ${d}`} selected={day === d} onPress={() => setDay(d)} />
        ))}
      </View>
      {config ? (
        <Text style={styles.hint}>
          Después del día {day} hay {config.gracePeriodDays} días de gracia; luego se considera vencido.
        </Text>
      ) : null}
    </Sheet>
  );
}

// ─── Exportar ────────────────────────────────────────────────

function ExportSheet({ visible, buildingId, buildingName, period, onClose }: { visible: boolean; buildingId: string; buildingName: string; period: string; onClose: () => void }) {
  const [kind, setKind] = useState<ExportKind>('charges');
  const [span, setSpan] = useState<'month' | 'quarter' | 'year' | 'all'>('month');
  const [busy, setBusy] = useState(false);
  const range: ExportRange =
    span === 'month' ? { from: period, to: period }
    : span === 'quarter' ? { from: shiftPeriod(period, -2), to: period }
    : span === 'year' ? { from: `${period.slice(0, 4)}-01`, to: `${period.slice(0, 4)}-12` }
    : null;
  const run = async () => {
    setBusy(true);
    try {
      const n = await shareFinanceCsv(buildingId, buildingName, kind, kind === 'balances' ? null : range);
      if (!n) Alert.alert('Sin datos', 'No hay registros en ese periodo.');
      else onClose();
    } catch (e) {
      Alert.alert('No se pudo exportar', errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const KINDS: { k: ExportKind; title: string; text: string; icon: keyof typeof Feather.glyphMap }[] = [
    { k: 'charges', title: 'Cargos', text: 'Cuotas y extraordinarios con su estatus, recargos y días de atraso', icon: 'file-text' },
    { k: 'payments', title: 'Pagos', text: 'Cada pago registrado con fecha, monto y forma de pago', icon: 'credit-card' },
    { k: 'balances', title: 'Saldos', text: 'Situación actual de cada departamento', icon: 'users' },
  ];
  return (
    <Sheet
      visible={visible}
      title="Exportar finanzas"
      subtitle="Archivo CSV que abre en Excel, Numbers o Google Sheets."
      onClose={onClose}
      footer={<Button title="Exportar y compartir" icon="share" onPress={run} loading={busy} />}
    >
      <View style={{ gap: spacing.sm }}>
        {KINDS.map((x) => {
          const on = kind === x.k;
          return (
            <Pressable
              key={x.k}
              onPress={() => { haptic('select'); setKind(x.k); }}
              style={[styles.kindRow, on && styles.kindRowOn]}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={`${x.title}. ${x.text}`}
            >
              <Feather name={x.icon} size={18} color={on ? colors.primary : colors.gray500} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, on && { color: colors.primaryDark }]}>{x.title}</Text>
                <Text style={styles.rowSub}>{x.text}</Text>
              </View>
              <View style={[styles.radio, on && styles.radioOn]} />
            </Pressable>
          );
        })}
      </View>
      {kind !== 'balances' ? (
        <>
          <Text style={styles.label}>Periodo</Text>
          <View style={styles.chipsWrap}>
            <Chip label={periodLabel(period)} selected={span === 'month'} onPress={() => setSpan('month')} />
            <Chip label="Últimos 3 meses" selected={span === 'quarter'} onPress={() => setSpan('quarter')} />
            <Chip label={`Año ${period.slice(0, 4)}`} selected={span === 'year'} onPress={() => setSpan('year')} />
            <Chip label="Todo" selected={span === 'all'} onPress={() => setSpan('all')} />
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  seg: { paddingHorizontal: spacing.md, paddingBottom: spacing.sm, paddingTop: spacing.xs },
  stepper: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.surface, borderRadius: radius.lg, padding: 4, minHeight: 56 },
  stepBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  stepText: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text, textTransform: 'capitalize' },
  stepToday: { fontSize: fontSize.xs, color: colors.primary, fontWeight: '700', marginTop: 2 },
  kpiGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  kpiCard: { flexBasis: '47%', flexGrow: 1, backgroundColor: colors.surface, borderRadius: radius.lg, padding: spacing.md, gap: 4 },
  kpiIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  kpiLabel: { fontSize: fontSize.xs, color: colors.textMuted, fontWeight: '600' },
  kpiValue: { fontFamily: fonts.displayBold, fontSize: fontSize.lg, fontVariant: ['tabular-nums'] },
  cardTitle: { fontSize: fontSize.base, fontWeight: '800', color: colors.text },
  muted: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4, lineHeight: 19 },
  big: { fontFamily: fonts.display, fontSize: fontSize.xl, color: colors.text, fontVariant: ['tabular-nums'] },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  rowStart: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.surface, borderRadius: radius.md, paddingHorizontal: 12, minHeight: 46, borderWidth: 1, borderColor: colors.border },
  searchInput: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 10 },
  chips: { gap: 8, paddingVertical: 2 },
  chipsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  hint: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 6 },
  listCard: { backgroundColor: colors.surface, borderRadius: radius.lg, overflow: 'hidden' },
  chargeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: 12, minHeight: 64 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  rowTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  rowSub: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  lateText: { fontSize: fontSize.xs, color: '#C4262B', fontWeight: '700', marginTop: 2 },
  amount: { fontSize: fontSize.base, fontWeight: '800', color: colors.text, fontVariant: ['tabular-nums'] },
  amountBig: { fontFamily: fonts.displayBold, fontSize: fontSize.lg, color: colors.text, fontVariant: ['tabular-nums'] },
  detailBox: { backgroundColor: colors.gray50, borderRadius: radius.md, padding: spacing.md, gap: 8 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md },
  detailLabel: { fontSize: fontSize.sm, color: colors.textMuted },
  detailValue: { fontSize: fontSize.sm, color: colors.gray700, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  label: { fontSize: fontSize.sm, fontWeight: '700', color: colors.gray700, marginTop: spacing.md, marginBottom: 8 },
  targetGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  target: { flexBasis: '47%', flexGrow: 1, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, padding: 12, gap: 3, minHeight: 84 },
  targetTitle: { fontSize: fontSize.base, fontWeight: '800', color: colors.text, marginTop: 2 },
  targetText: { fontSize: fontSize.xs, color: colors.textMuted },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: spacing.md, minHeight: 44 },
  check: { width: 24, height: 24, borderRadius: 7, borderWidth: 1.5, borderColor: colors.gray300, alignItems: 'center', justifyContent: 'center' },
  checkOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  toggleText: { fontSize: fontSize.sm, color: colors.gray700, fontWeight: '600', flex: 1 },
  input: { borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: colors.text, backgroundColor: colors.white, minHeight: 48 },
  receipt: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.surface, borderRadius: radius.lg, padding: 12 },
  receiptImg: { width: 56, height: 56, borderRadius: radius.md, backgroundColor: colors.gray100 },
  kindRow: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, padding: 12, minHeight: 64 },
  kindRowOn: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: colors.gray300 },
  radioOn: { borderColor: colors.primary, borderWidth: 6 },
});
