/**
 * Shared pieces of the administration app: building selection, bottom sheet,
 * money/period formatting and the status vocab used by finance screens.
 */
import { ReactNode, useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, Modal, Pressable, ActivityIndicator, ScrollView } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../lib/hooks/useAuth';
import { adminListBuildings } from '../../lib/graphql/admin';
import { reportIfFault } from '../../lib/errors';
import { colors, spacing, fontSize, radius, fonts } from '../../lib/theme';
import { EmptyState, IconBubble, PressableScale, haptic, useSheetKeyboard } from '../ui';

export const adminClient = generateClient();

export type Building = {
  id: string;
  name: string;
  address?: string | null;
  plan?: { modules: string[]; guardStations?: number; adminSeats?: number | null } | null;
};

// ─── Formatting ──────────────────────────────────────────────

export const money = (n: number | null | undefined) =>
  `$${(n ?? 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Days whose bookings may still have a payment to review. */
export const paymentRange = () => {
  const day = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date(Date.now() + n * 864e5));
  return { fromDate: day(-30), toDate: day(180) };
};

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** YYYY-MM in Mexico City time. */
export const currentPeriod = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);

export const periodLabel = (p: string) => {
  const [y, m] = p.split('-').map(Number);
  return `${MONTHS[(m || 1) - 1]} ${y}`;
};

export const shiftPeriod = (p: string, delta: number) => {
  const [y, m] = p.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

export const shortDate = (iso: string) =>
  new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' });

/** User-facing message for a caught error; real server faults are also reported to UrbantIA. */
export const errMsg = (e: unknown, fallback = 'Intenta de nuevo.') => {
  reportIfFault('admin', e);
  return (e as { errors?: { message?: string }[] })?.errors?.[0]?.message || (e as Error)?.message || fallback;
};

// ─── Status vocab ────────────────────────────────────────────

export const CHARGE_STATUS: Record<string, { label: string; color: string; bg: string; icon: keyof typeof Feather.glyphMap }> = {
  PENDING: { label: 'En tiempo', color: colors.primaryDark, bg: colors.primaryLight, icon: 'clock' },
  PARTIAL: { label: 'Parcial', color: colors.warning, bg: colors.warningLight, icon: 'pie-chart' },
  OVERDUE: { label: 'Vencido', color: '#C4262B', bg: colors.errorLight, icon: 'alert-circle' },
  PAID: { label: 'Pagado', color: '#0B6B36', bg: colors.successLight, icon: 'check-circle' },
  WAIVED: { label: 'Condonado', color: colors.gray600, bg: colors.gray100, icon: 'slash' },
};

/** A pending/partial charge past its due date + grace reads as "Vencido" even before late fees are applied. */
export const chargeView = (c: { status: string; daysOverdue?: number | null }) =>
  (c.status === 'PENDING' || c.status === 'PARTIAL') && (c.daysOverdue ?? 0) > 0
    ? { ...CHARGE_STATUS.OVERDUE, label: c.status === 'PARTIAL' ? 'Parcial vencido' : 'Vencido' }
    : CHARGE_STATUS[c.status] ?? CHARGE_STATUS.PENDING;

export const STANDING: Record<string, { label: string; color: string; bg: string }> = {
  AL_CORRIENTE: { label: 'Al corriente', color: '#0B6B36', bg: colors.successLight },
  EN_TIEMPO: { label: 'En tiempo', color: colors.primaryDark, bg: colors.primaryLight },
  CON_ADEUDO: { label: 'Con adeudo', color: '#C4262B', bg: colors.errorLight },
  A_FAVOR: { label: 'Saldo a favor', color: colors.accentText, bg: '#E3F5F8' },
};

export const PAY_METHOD: Record<string, string> = {
  SPEI: 'Transferencia SPEI',
  CASH: 'Efectivo',
  CHECK: 'Cheque',
  DEPOSIT: 'Depósito',
  OTHER: 'Otro',
};

// ─── Buildings ───────────────────────────────────────────────

/** Per signed-in user, so switching accounts on a device never shows the previous one's buildings. */
let buildingsCache: { sub: string; items: Building[] } | null = null;
let buildingsInflight: Promise<Building[]> | null = null;

export function useBuildings() {
  const { user } = useAuth();
  const sub = user?.sub ?? '';
  const cached = buildingsCache && buildingsCache.sub === sub ? buildingsCache.items : null;
  const [buildings, setBuildings] = useState<Building[] | null>(cached);
  const [error, setError] = useState(false);
  const load = useCallback(async () => {
    if (!sub) return;
    setError(false);
    try {
      if (!buildingsInflight) {
        buildingsInflight = (adminClient.graphql({ query: adminListBuildings }) as Promise<{ data: { listBuildings: { items: Building[] } } }>)
          .then((r) => r.data.listBuildings.items)
          .finally(() => (buildingsInflight = null));
      }
      const items = await buildingsInflight;
      buildingsCache = { sub, items };
      setBuildings(items);
    } catch {
      setError(true);
    }
  }, [sub]);
  useEffect(() => {
    if (cached) setBuildings(cached);
    else load();
  }, [load]);
  return { buildings: cached ?? (buildingsCache?.sub === sub ? buildings : null), error, reload: load };
}

/** The building the admin is working on, and its name. */
export function useAdminBuilding() {
  const { user } = useAuth();
  const { buildings } = useBuildings();
  const building = buildings?.find((b) => b.id === user?.buildingId) ?? null;
  return { buildingId: user?.buildingId ?? null, building, buildings };
}

/**
 * Renders children only once a building is selected. With one building it is
 * picked automatically; with several the admin chooses.
 */
export function BuildingGate({ children }: { children: ReactNode }) {
  const { user, selectBuilding, signOut } = useAuth();
  const { buildings, error, reload } = useBuildings();
  const valid = !!user?.buildingId && (!buildings || buildings.some((b) => b.id === user.buildingId));

  useEffect(() => {
    if (buildings && buildings.length === 1 && user?.buildingId !== buildings[0].id) selectBuilding(buildings[0].id);
  }, [buildings, user?.buildingId, selectBuilding]);

  if (valid) return <>{children}</>;
  if (error) {
    return (
      <View style={styles.center}>
        <EmptyState icon="wifi-off" title="Sin conexión" text="No pudimos cargar tus edificios." action="Reintentar" onAction={reload} />
      </View>
    );
  }
  if (!buildings || buildings.length === 1) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }
  if (!buildings.length) {
    return (
      <View style={styles.center}>
        <EmptyState icon="home" title="Aún no hay edificios" text="Da de alta tu primer edificio desde el panel web." action="Cerrar sesión" onAction={signOut} />
      </View>
    );
  }
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.background }} contentContainerStyle={styles.pickWrap}>
      <Text style={styles.pickTitle}>¿Qué edificio quieres administrar?</Text>
      <Text style={styles.pickSub}>Puedes cambiarlo cuando quieras desde Más.</Text>
      <BuildingList buildings={buildings} selected={null} onSelect={(id) => selectBuilding(id)} />
    </ScrollView>
  );
}

function BuildingList({ buildings, selected, onSelect }: { buildings: Building[]; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <View style={{ gap: spacing.sm }}>
      {buildings.map((b) => {
        const on = b.id === selected;
        return (
          <PressableScale
            key={b.id}
            onPress={() => { haptic('select'); onSelect(b.id); }}
            style={[styles.bRow, on && styles.bRowOn]}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={`Administrar ${b.name}`}
          >
            <IconBubble icon="home" color={on ? colors.white : colors.primary} bg={on ? colors.primary : colors.primaryLight} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.bName} numberOfLines={1}>{b.name}</Text>
              {b.address ? <Text style={styles.bAddr} numberOfLines={1}>{b.address}</Text> : null}
            </View>
            {on ? <Feather name="check" size={20} color={colors.primary} /> : <Feather name="chevron-right" size={18} color={colors.gray400} />}
          </PressableScale>
        );
      })}
    </View>
  );
}

/** Building name pill for headers; opens a picker when there is more than one building. */
export function BuildingSwitcher({ tone = 'light' }: { tone?: 'light' | 'glass' }) {
  const { user, selectBuilding } = useAuth();
  const { buildings } = useBuildings();
  const [open, setOpen] = useState(false);
  const current = buildings?.find((b) => b.id === user?.buildingId);
  const many = (buildings?.length ?? 0) > 1;
  const glass = tone === 'glass';
  return (
    <>
      <Pressable
        onPress={() => many && setOpen(true)}
        disabled={!many}
        style={({ pressed }) => [styles.pill, glass ? styles.pillGlass : styles.pillLight, pressed && { opacity: 0.75 }]}
        accessibilityRole="button"
        accessibilityLabel={many ? `Edificio: ${current?.name ?? ''}. Cambiar de edificio` : `Edificio: ${current?.name ?? ''}`}
        hitSlop={6}
      >
        <Feather name="home" size={13} color={glass ? colors.ink : colors.primaryDark} />
        <Text style={[styles.pillText, { color: glass ? colors.ink : colors.primaryDark }]} numberOfLines={1}>
          {current?.name ?? 'Edificio'}
        </Text>
        {many ? <Feather name="chevron-down" size={14} color={glass ? colors.ink : colors.primaryDark} /> : null}
      </Pressable>
      <Sheet visible={open} title="Cambiar de edificio" onClose={() => setOpen(false)}>
        {buildings ? (
          <BuildingList
            buildings={buildings}
            selected={user?.buildingId ?? null}
            onSelect={(id) => { selectBuilding(id); setOpen(false); }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

// ─── Bottom sheet ────────────────────────────────────────────

export function Sheet({
  visible,
  title,
  subtitle,
  onClose,
  children,
  footer,
  maxHeight = 520,
}: {
  visible: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  maxHeight?: number;
}) {
  const kb = useSheetKeyboard();
  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel="Cerrar" />
        <View style={[styles.sheet, kb.sheetStyle]}>
          <View style={styles.grab} />
          <View style={styles.sheetHead}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.sheetTitle} numberOfLines={2}>{title}</Text>
              {subtitle ? <Text style={styles.sheetSub} numberOfLines={2}>{subtitle}</Text> : null}
            </View>
            <Pressable onPress={onClose} style={styles.closeBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel="Cerrar">
              <Feather name="x" size={20} color={colors.gray600} />
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: kb.maxHeight(maxHeight) }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            {children}
          </ScrollView>
          {footer ? <View style={styles.sheetFoot}>{footer}</View> : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.background, padding: spacing.lg },
  pickWrap: { padding: spacing.md, paddingTop: 96, gap: spacing.sm },
  pickTitle: { fontFamily: fonts.display, fontSize: 26, color: colors.text },
  pickSub: { fontSize: fontSize.sm, color: colors.textMuted, marginBottom: spacing.md },
  bRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: 1.5,
    borderColor: colors.border,
    minHeight: 64,
  },
  bRowOn: { borderColor: colors.primary },
  bName: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  bAddr: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, minHeight: 34, borderRadius: radius.full, alignSelf: 'flex-start', maxWidth: 260 },
  pillLight: { backgroundColor: colors.primaryLight },
  pillGlass: { backgroundColor: 'rgba(255,255,255,0.85)' },
  pillText: { fontSize: fontSize.sm, fontWeight: '700', flexShrink: 1 },
  overlay: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: colors.white,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
  },
  grab: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: colors.gray200, marginTop: 8, marginBottom: 4 },
  sheetHead: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, paddingVertical: spacing.sm },
  sheetTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.lg, color: colors.text },
  sheetSub: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  closeBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.gray50, marginTop: -4 },
  sheetFoot: { paddingTop: spacing.md, gap: spacing.sm },
});
