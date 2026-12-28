/**
 * Resident — Paquetes: pending pickups and full history in one place.
 */
import { useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { PickupShareSheet } from '../../../components/PickupShareSheet';
import { router, useFocusEffect } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useProfile } from '../../../lib/hooks/useProfile';
import { listMyPackages } from '../../../lib/graphql/operations';
import { colors, fonts, fontSize, radius, spacing, statusConfig } from '../../../lib/theme';
import {
  Badge,
  EmptyState,
  FadeIn,
  IconBubble,
  PageHeader,
  PressableScale,
  Segmented,
  SkeletonList,
  useTabBarSpace,
} from '../../../components/ui';

type Pkg = {
  id: string;
  buildingId: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  trackingNumber?: string;
  recipientName?: string;
  pickupCode: string;
  createdAt: string;
  deliveredAt?: string;
  towerName?: string;
  unitNumber?: string;
  shareToken?: string | null;
  sharedPickerName?: string | null;
};

const client = generateClient();
const isPending = (p: Pkg) => p.status === 'RECIBIDO' || p.status === 'NOTIFICADO';
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });

export default function ResidentPackages() {
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  const { profile } = useProfile();
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [items, setItems] = useState<Pkg[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [sharing, setSharing] = useState<Pkg | null>(null);

  const load = useCallback(async () => {
    if (!user?.residentId) return;
    try {
      const r = (await client.graphql({
        query: listMyPackages,
        variables: { residentId: user.residentId, limit: 100 },
      })) as { data: { listMyPackages: { items: Pkg[] } } };
      setItems([...r.data.listMyPackages.items].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)));
      setError(false);
    } catch {
      setError(true);
      setItems((prev) => prev ?? []);
    }
  }, [user?.residentId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const pending = useMemo(() => (items ?? []).filter(isPending), [items]);
  const history = useMemo(() => (items ?? []).filter((p) => !isPending(p)), [items]);
  const data = tab === 'pending' ? pending : history;

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  return (
    <View style={styles.flex}>
      <PageHeader title="Paquetes" subtitle="Lo que ha llegado a tu departamento" />
      <View style={styles.segWrap}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'pending', label: 'Por recoger', count: pending.length },
            { value: 'history', label: 'Historial' },
          ]}
        />
      </View>

      {items === null ? (
        <View style={styles.pad}>
          <SkeletonList rows={4} />
        </View>
      ) : (
        <FlatList
          data={data}
          keyExtractor={(p) => p.id}
          contentContainerStyle={[styles.pad, { paddingBottom: bottom, gap: spacing.sm }, data.length === 0 && { flexGrow: 1 }]}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={
            error ? (
              <EmptyState icon="wifi-off" title="No pudimos cargar tus paquetes" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={onRefresh} />
            ) : tab === 'pending' ? (
              <EmptyState icon="inbox" title="Nada por recoger" text="Te avisaremos con una notificación en cuanto llegue algo para ti." />
            ) : (
              <EmptyState icon="archive" title="Sin historial todavía" text="Aquí verás los paquetes que ya recogiste." />
            )
          }
          renderItem={({ item, index }) => (
            <FadeIn index={index}>
              <PackageRow p={item} holder={profile?.fullName} onShare={() => setSharing(item)} />
            </FadeIn>
          )}
        />
      )}
      <PickupShareSheet
        pkg={sharing}
        onClose={() => setSharing(null)}
        onChanged={(id, shareToken, sharedPickerName) =>
          setItems((prev) => prev?.map((p) => (p.id === id ? { ...p, shareToken, sharedPickerName } : p)) ?? prev)
        }
      />
    </View>
  );
}

function PackageRow({ p, holder, onShare }: { p: Pkg; holder?: string; onShare: () => void }) {
  // Only call out the addressee when it isn't the account holder.
  const forOther = !!p.recipientName && p.recipientName.trim().toLowerCase() !== (holder ?? '').trim().toLowerCase();
  const cfg = statusConfig[p.status] ?? statusConfig.RECIBIDO;
  const pending = isPending(p);
  return (
    <PressableScale
      style={styles.row}
      scaleTo={0.985}
      onPress={() => router.push(`/(resident)/${p.id}?buildingId=${p.buildingId}`)}
      accessibilityRole="button"
      accessibilityLabel={`${p.carrier ?? 'Paquete'}, ${cfg.label}${pending ? `, código ${p.pickupCode}` : ''}`}
    >
      <IconBubble icon={cfg.icon as any} color={cfg.color} bg={cfg.bg} size={44} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.carrier} numberOfLines={1}>{p.carrier ?? 'Paquete'}</Text>
        <Text style={styles.meta} numberOfLines={1}>
          {forOther ? `Para ${p.recipientName} · ` : ''}
          {pending ? `Llegó ${fmtDate(p.createdAt)}` : p.deliveredAt ? `Entregado ${fmtDate(p.deliveredAt)}` : fmtDate(p.createdAt)}
        </Text>
        {!pending ? <View style={{ marginTop: 6 }}><Badge label={cfg.label} color={cfg.color} bg={cfg.bg} /></View> : null}
        {pending ? (
          <Pressable
            onPress={onShare}
            hitSlop={8}
            style={styles.shareLink}
            accessibilityRole="button"
            accessibilityLabel={p.shareToken ? 'Ver ficha de retiro compartida' : 'Compartir ficha para que alguien más lo recoja'}
          >
            <Feather name={p.shareToken ? 'check-circle' : 'share-2'} size={14} color={p.shareToken ? colors.success : colors.primary} />
            <Text style={[styles.shareText, p.shareToken && { color: colors.success }]} numberOfLines={1}>
              {p.shareToken ? `Compartida${p.sharedPickerName ? ` con ${p.sharedPickerName}` : ''}` : 'Que vaya otro'}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {pending ? (
        <View style={styles.code}>
          <Text style={styles.codeLabel}>CÓDIGO</Text>
          <Text style={styles.codeValue}>{p.pickupCode}</Text>
        </View>
      ) : null}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  segWrap: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md },
  pad: { paddingHorizontal: spacing.md },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.gray100,
    minHeight: 76,
  },
  carrier: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  shareLink: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 4, minHeight: 32, alignSelf: 'flex-start', maxWidth: '100%' },
  shareText: { fontSize: fontSize.sm + 1, fontWeight: '700', color: colors.primary, flexShrink: 1 },
  code: { backgroundColor: colors.primaryLight, borderRadius: 12, paddingVertical: 6, paddingHorizontal: 9, flexShrink: 0, alignItems: 'center' },
  codeLabel: { fontSize: 11, fontWeight: '800', color: colors.primaryDark, letterSpacing: 1.2 },
  codeValue: { fontFamily: fonts.display, fontSize: 20, color: colors.primaryDark, letterSpacing: 1 },
});
