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
  adminCountPackages,
  adminFinanceSummary,
  adminListReceipts,
  adminListReports,
} from '../../../lib/graphql/admin';
import { colors, spacing, fontSize, radius, fonts, shadow } from '../../../lib/theme';
import {
  Card,
  FadeIn,
  GlassStat,
  HeroHeader,
  IconBubble,
  IconName,
  ListItem,
  PressableScale,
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
  periodLabel,
  shortDate,
  useAdminBuilding,
} from '../../../components/admin/kit';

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
  { label: 'Publicar aviso', sub: 'A todos los residentes', icon: 'volume-2', color: colors.primary, bg: colors.primaryLight, to: '/(admin)/(tabs)/more?compose=1', module: ['COMMUNITY'] },
  { label: 'Cobranza', sub: 'Cargos y estatus', icon: 'dollar-sign', color: '#0B6B36', bg: colors.successLight, to: '/(admin)/(tabs)/finance?tab=charges', module: ['FINANCE'] },
  { label: 'Residentes', sub: 'Invitaciones y app', icon: 'users', color: colors.accentText, bg: '#E3F5F8', to: '/(admin)/(tabs)/residents' },
  { label: 'Modo caseta', sub: 'Paquetes y visitas', icon: 'shield', color: colors.ink, bg: colors.gray100, to: '/(guard)/(tabs)', module: ['PACKAGES', 'VISITS'] },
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
  const pkg = has('PACKAGES');
  const period = currentPeriod();
  const [summary, setSummary] = useState<Summary | null | undefined>(undefined);
  const [reports, setReports] = useState<Report[] | null>(null);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [inCaseta, setInCaseta] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!buildingId) return;
    const q = (query: string, variables: Record<string, unknown>, on = true) =>
      !on ? Promise.reject(new Error('off')) : (adminClient.graphql({ query, variables }) as Promise<{ data: any }>).then((r) => r.data);
    const [s, rp, rc, p1, p2] = await Promise.allSettled([
      q(adminFinanceSummary, { buildingId, period }, fin),
      q(adminListReports, { buildingId }, com),
      q(adminListReceipts, { buildingId, status: 'PENDING' }, fin),
      q(adminCountPackages, { buildingId, status: 'RECIBIDO' }, pkg),
      q(adminCountPackages, { buildingId, status: 'NOTIFICADO' }, pkg),
    ]);
    setSummary(s.status === 'fulfilled' ? s.value.getFinanceSummary : null);
    setReports(rp.status === 'fulfilled' ? rp.value.listReports.items : []);
    setReceipts(rc.status === 'fulfilled' ? rc.value.listPaymentReceipts.items : []);
    setInCaseta(
      (p1.status === 'fulfilled' ? p1.value.listPackagesByStatus.items.length : 0) +
        (p2.status === 'fulfilled' ? p2.value.listPackagesByStatus.items.length : 0),
    );
  }, [buildingId, period, fin, com, pkg]);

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
      <StatusBar style="light" />
      <ScrollView
        contentContainerStyle={{ paddingBottom: bottom }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.white} progressViewOffset={40} />}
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
          {com || fin || pkg ? (
            <View style={styles.stats}>
              {com ? <GlassStat icon="alert-triangle" value={reports ? open.length : '–'} label="Incidencias" onPress={() => router.navigate('/(admin)/(tabs)/reports')} /> : null}
              {fin ? <GlassStat icon="file-text" value={receipts ? receipts.length : '–'} label="Por revisar" onPress={() => router.navigate('/(admin)/(tabs)/finance?tab=receipts')} /> : null}
              {pkg ? <GlassStat icon="package" value={inCaseta ?? '–'} label="En caseta" onPress={() => router.navigate('/(guard)/(tabs)')} /> : null}
            </View>
          ) : null}
        </HeroHeader>

        <View style={styles.body}>
          {has('ADMIN_ASSISTANT') ? <FadeIn>
            <PressableScale
              style={styles.assistant}
              onPress={() => router.push('/(admin)/assistant')}
              accessibilityRole="button"
              accessibilityLabel="Pregúntale al asistente"
            >
              <View style={styles.assistantIcon}>
                <Feather name="message-circle" size={22} color={colors.white} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.assistantTitle}>Pregúntale al asistente</Text>
                <Text style={styles.assistantText}>Cobranza, adeudos, incidencias y avisos</Text>
              </View>
              <Feather name="chevron-right" size={20} color={colors.accent} />
            </PressableScale>
          </FadeIn> : null}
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
            {ACTIONS.filter((a) => !a.module || a.module.some(has)).map((a, i) => (
              <FadeIn key={a.label} index={i} style={styles.gridCell}>
                <PressableScale
                  style={styles.action}
                  onPress={() => router.navigate(a.to as any)}
                  hapticKind="medium"
                  accessibilityRole="button"
                  accessibilityLabel={`${a.label}. ${a.sub}`}
                >
                  <IconBubble icon={a.icon} color={a.color} bg={a.bg} size={44} />
                  <Text style={styles.actionTitle}>{a.label}</Text>
                  <Text style={styles.actionSub} numberOfLines={1}>{a.sub}</Text>
                </PressableScale>
              </FadeIn>
            ))}
          </View>

          {receipts && receipts.length > 0 ? (
            <>
              <SectionHeader title="Comprobantes por revisar" action="Revisar" onAction={() => router.navigate('/(admin)/(tabs)/finance?tab=receipts')} />
              <View style={{ gap: spacing.sm }}>
                {receipts.slice(0, 3).map((r) => (
                  <ListItem
                    key={r.id}
                    icon="file-text"
                    iconColor="#0B6B36"
                    iconBg={colors.successLight}
                    title={`${money(r.amount)} · ${r.residentName ?? 'Residente'}`}
                    subtitle={`${[r.towerName, r.unitNumber && `Depto ${r.unitNumber}`].filter(Boolean).join(' · ')} · enviado ${shortDate(r.createdAt)}`}
                    onPress={() => router.navigate('/(admin)/(tabs)/finance?tab=receipts')}
                  />
                ))}
              </View>
            </>
          ) : null}

          {open.length > 0 ? (
            <>
              <SectionHeader title="Incidencias abiertas" action="Ver todas" onAction={() => router.navigate('/(admin)/(tabs)/reports')} />
              <View style={{ gap: spacing.sm }}>
                {open.slice(0, 3).map((r) => (
                  <ListItem
                    key={r.id}
                    icon={r.photoUrls?.length ? 'image' : 'alert-triangle'}
                    iconColor={colors.warning}
                    iconBg={colors.warningLight}
                    title={`${r.category} · ${[r.towerName, r.unitNumber].filter(Boolean).join(' ') || r.residentName || ''}`}
                    subtitle={r.description}
                    onPress={() => router.navigate('/(admin)/(tabs)/reports')}
                  />
                ))}
              </View>
            </>
          ) : reports && com ? (
            <View style={styles.allClear}>
              <Feather name="check-circle" size={16} color={colors.success} />
              <Text style={styles.allClearText}>Sin incidencias abiertas</Text>
            </View>
          ) : null}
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
  assistant: {
    marginTop: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.ink,
    borderRadius: radius.lg,
    padding: spacing.md,
  },
  assistantIcon: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.inkSoft, alignItems: 'center', justifyContent: 'center' },
  assistantTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.base, color: colors.white },
  assistantText: { fontSize: fontSize.sm, color: 'rgba(255,255,255,0.72)', marginTop: 2 },
  flex: { flex: 1, backgroundColor: colors.background },
  stats: { flexDirection: 'row', gap: 10, marginTop: spacing.md },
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
  action: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    minHeight: 118,
    gap: 6,
    ...shadow.card,
  },
  actionTitle: { fontSize: fontSize.base, fontWeight: '800', color: colors.text, marginTop: 4 },
  actionSub: { fontSize: fontSize.xs, color: colors.textMuted },
  allClear: { flexDirection: 'row', alignItems: 'center', gap: 8, justifyContent: 'center', paddingVertical: spacing.lg },
  allClearText: { fontSize: fontSize.sm, color: colors.textMuted, fontWeight: '600' },
});
