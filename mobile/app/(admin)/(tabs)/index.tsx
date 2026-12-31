/**
 * Administración — Inicio: what needs attention today in the selected building.
 */
import { useCallback, useState } from 'react';
import { View, Text, StyleSheet, RefreshControl, ScrollView } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { router, useFocusEffect } from 'expo-router';
import { useModules, type ModuleKey } from '../../../lib/hooks/useModules';
import { Feather } from '@expo/vector-icons';
import {
  adminFinanceSummary,
  adminListReceipts,
  adminListReports,
  adminListReservationPayments,
} from '../../../lib/graphql/admin';
import { colors, spacing, fontSize, fonts } from '../../../lib/theme';
import {
  Card,
  HeroHeader,
  IconBubble,
  IconName,
  ListItem,
  SectionHeader,
  Skeleton,
  useTabBarSpace,
} from '../../../components/ui';
import {
  BuildingGate,
  BuildingSwitcher,
  adminClient,
  currentPeriod,
  money,
  paymentRange,
  periodLabel,
  useAdminBuilding,
} from '../../../components/admin/kit';
import { AssistantBarSlot } from '../../../components/AssistantButton';
import { BigAction } from '../../../components/flow';

type Summary = {
  totalCharged: number;
  totalCollected: number;
  totalPending: number;
  totalOverdue: number;
  unitsTotal: number;
  unitsPaid: number;
  unitsOverdue: number;
};
type Report = { id: string; category: string; description: string; residentName: string | null; towerName: string | null; unitNumber: string | null; status: string; createdAt: string; photoUrls?: string[] | null };
type Receipt = { id: string; residentName: string | null; towerName: string | null; unitNumber: string | null; amount: number; createdAt: string };

const ACTIONS: { label: string; sub: string; icon: IconName; color: string; bg: string; to: string; module?: ModuleKey[] }[] = [
  { label: 'Publicar aviso', sub: 'A todos los vecinos', icon: 'volume-2', color: colors.primary, bg: colors.primaryLight, to: '/(admin)/(tabs)/more?compose=1', module: ['COMMUNITY'] },
  { label: 'Ver quién debe', sub: 'Cargos y pagos', icon: 'dollar-sign', color: '#0B6B36', bg: colors.successLight, to: '/(admin)/(tabs)/finance?tab=charges', module: ['FINANCE'] },
  { label: 'Residentes', sub: 'Invitaciones y app', icon: 'users', color: colors.accentText, bg: '#E3F5F8', to: '/(admin)/(tabs)/residents' },
  { label: 'Modo caseta', sub: 'Recibir y entregar', icon: 'shield', color: colors.ink, bg: colors.gray100, to: '/(guard)', module: ['PACKAGES', 'VISITS'] },
];

export default function AdminHome() {
  return (
    <BuildingGate>
      <Home />
    </BuildingGate>
  );
}

function Home() {
  const { buildingId, building } = useAdminBuilding();
  const bottom = useTabBarSpace();
  const { has } = useModules();
  const fin = has('FINANCE');
  const com = has('COMMUNITY');
  const period = currentPeriod();
  const [summary, setSummary] = useState<Summary | null | undefined>(undefined);
  const [reports, setReports] = useState<Report[] | null>(null);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  // Amenity bookings: receipts waiting for a decision, and how many still have to pay
  const [amenityPays, setAmenityPays] = useState<number[]>([]);
  const [amenityUnpaid, setAmenityUnpaid] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const amen = has('AMENITIES');

  const load = useCallback(async () => {
    if (!buildingId) return;
    const q = (query: string, variables: Record<string, unknown>, on = true) =>
      !on ? Promise.reject(new Error('off')) : (adminClient.graphql({ query, variables }) as Promise<{ data: any }>).then((r) => r.data);
    const [s, rp, rc, ap] = await Promise.allSettled([
      q(adminFinanceSummary, { buildingId, period }, fin),
      q(adminListReports, { buildingId }, com),
      q(adminListReceipts, { buildingId, status: 'PENDING' }, fin),
      q(adminListReservationPayments, { buildingId, ...paymentRange() }, amen),
    ]);
    setSummary(s.status === 'fulfilled' ? s.value.getFinanceSummary : null);
    setReports(rp.status === 'fulfilled' ? rp.value.listReports.items : []);
    const pays: { payment?: { status: string; amount: number } | null }[] = ap.status === 'fulfilled' ? ap.value.listReservations.items : [];
    setAmenityPays(pays.flatMap((x) => (x.payment?.status === 'IN_REVIEW' ? [x.payment.amount] : [])));
    setAmenityUnpaid(pays.filter((x) => x.payment?.status === 'PENDING').length);
    setReceipts(rc.status === 'fulfilled' ? rc.value.listPaymentReceipts.items : []);
  }, [buildingId, period, fin, com, amen]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const open = (reports ?? []).filter((r) => r.status !== 'RESOLVED');
  const pct = summary && summary.totalCharged > 0 ? Math.min(1, summary.totalCollected / summary.totalCharged) : 0;

  return (
    <View style={styles.flex}>
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={{ paddingBottom: bottom }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} progressViewOffset={40} />}
        showsVerticalScrollIndicator={false}
      >
        <HeroHeader
          eyebrow="Administración"
          title={building?.name ?? 'Tu edificio'}
          subtitle={new Date().toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })}
        >
          <View style={{ marginTop: spacing.sm }}>
            <BuildingSwitcher tone="glass" />
          </View>
        </HeroHeader>

        <View style={styles.body}>
          <AssistantBarSlot />
          {/* To do: the only list that asks something of the administrator */}
          {receipts && reports ? (
            receipts.length + open.length + amenityPays.length + amenityUnpaid === 0 ? (
              <View style={styles.allClear}>
                <View style={styles.allClearIcon}><Feather name="check" size={24} color={colors.white} /></View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.allClearTitle}>Todo al día</Text>
                  <Text style={styles.muted}>No tienes pagos ni reportes por atender.</Text>
                </View>
              </View>
            ) : (
              <>
                <SectionHeader title={receipts.length + open.length + amenityPays.length ? `Por atender (${receipts.length + open.length + amenityPays.length})` : 'En espera'} />
                <View style={{ gap: spacing.sm }}>
                  {receipts.length ? (
                    <ListItem
                      icon="file-text"
                      iconColor="#0B6B36"
                      iconBg={colors.successLight}
                      title={receipts.length === 1 ? 'Revisa 1 comprobante' : `Revisa ${receipts.length} comprobantes`}
                      subtitle={`${money(receipts.reduce((t, r) => t + r.amount, 0))} por aprobar`}
                      onPress={() => router.navigate('/(admin)/(tabs)/finance?tab=receipts')}
                    />
                  ) : null}
                  {amenityPays.length || amenityUnpaid ? (
                    <ListItem
                      icon="calendar"
                      iconColor={amenityPays.length ? '#0B6B36' : colors.gray600}
                      iconBg={amenityPays.length ? colors.successLight : colors.gray100}
                      title="Amenidades pendientes"
                      subtitle={[
                        amenityPays.length ? `${amenityPays.length} comprobante${amenityPays.length === 1 ? '' : 's'} por revisar (${money(amenityPays.reduce((t, n) => t + n, 0))})` : '',
                        amenityUnpaid ? `${amenityUnpaid} sin pagar` : '',
                      ].filter(Boolean).join(' · ')}
                      onPress={() => router.push('/(admin)/amenity-payments' as never)}
                    />
                  ) : null}
                  {open.slice(0, 3).map((r) => (
                    <ListItem
                      key={r.id}
                      icon={r.photoUrls?.length ? 'image' : 'tool'}
                      iconColor={colors.warning}
                      iconBg={colors.warningLight}
                      title={r.description}
                      subtitle={`${r.category} · ${[r.towerName, r.unitNumber].filter(Boolean).join(' ') || r.residentName || ''}`}
                      onPress={() => router.navigate('/(admin)/(tabs)/reports')}
                    />
                  ))}
                  {open.length > 3 ? <SectionHeader title="" action={`Ver los ${open.length} reportes`} onAction={() => router.navigate('/(admin)/(tabs)/reports')} /> : null}
                </View>
              </>
            )
          ) : null}
          {fin ? <SectionHeader title={`Cobranza de ${periodLabel(period)}`} action="Ver finanzas" onAction={() => router.navigate('/(admin)/(tabs)/finance')} /> : null}
          {fin ? <Card>
            {summary === undefined ? (
              <View style={{ gap: 10 }}>
                <Skeleton height={30} width="55%" />
                <Skeleton height={10} />
                <Skeleton height={14} width="70%" />
              </View>
            ) : summary === null || summary.unitsTotal === 0 ? (
              <View style={styles.emptyRow}>
                <IconBubble icon="calendar" />
                <View style={{ flex: 1 }}>
                  <Text style={styles.emptyTitle}>Sin cuotas este mes</Text>
                  <Text style={styles.muted}>Genera las cuotas de mantenimiento desde Finanzas.</Text>
                </View>
              </View>
            ) : (
              <>
                <View style={styles.collectRow}>
                  <Text style={styles.collectBig}>{money(summary.totalCollected)}</Text>
                  <Text style={styles.collectOf}>de {money(summary.totalCharged)}</Text>
                </View>
                <View
                  style={styles.bar}
                  accessibilityRole="progressbar"
                  accessibilityValue={{ min: 0, max: 100, now: Math.round(pct * 100) }}
                  accessibilityLabel="Porcentaje cobrado"
                >
                  <View style={[styles.barFill, { width: `${Math.round(pct * 100)}%` }]} />
                </View>
                <View style={styles.kpis}>
                  <Kpi label="Pagaron" value={`${summary.unitsPaid}/${summary.unitsTotal}`} color="#0B6B36" />
                  <Kpi label="Por cobrar" value={money(summary.totalPending)} color={colors.primaryDark} />
                  <Kpi label="Vencido" value={money(summary.totalOverdue)} color="#C4262B" />
                </View>
              </>
            )}
          </Card> : null}

          <View style={styles.grid}>
            {ACTIONS.filter((a) => !a.module || a.module.some(has)).map((a) => (
              <View key={a.label} style={styles.gridCell}>
                <BigAction compact icon={a.icon} title={a.label} sub={a.sub} onPress={() => router.navigate(a.to as any)} />
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function Kpi({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={styles.kpiLabel}>{label}</Text>
      <Text style={[styles.kpiValue, { color }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.md, gap: spacing.sm },
  collectRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' },
  collectBig: { fontFamily: fonts.display, fontSize: 30, color: colors.text, fontVariant: ['tabular-nums'] },
  collectOf: { fontSize: fontSize.sm, color: colors.textMuted },
  bar: { height: 10, borderRadius: 5, backgroundColor: colors.gray100, overflow: 'hidden', marginTop: 12 },
  barFill: { height: '100%', borderRadius: 5, backgroundColor: colors.success },
  kpis: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.md },
  kpiLabel: { fontSize: fontSize.xs, color: colors.textMuted, fontWeight: '600' },
  kpiValue: { fontSize: fontSize.base, fontWeight: '800', marginTop: 2, fontVariant: ['tabular-nums'] },
  emptyRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  emptyTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  muted: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
  gridCell: { width: '48.5%', flexGrow: 1 },
  allClear: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16, borderRadius: 24, backgroundColor: colors.successLight, marginTop: spacing.sm },
  allClearIcon: { width: 46, height: 46, borderRadius: 23, backgroundColor: colors.success, alignItems: 'center', justifyContent: 'center' },
  allClearTitle: { fontFamily: fonts.displayBold, fontSize: 18, color: colors.ink },
});
