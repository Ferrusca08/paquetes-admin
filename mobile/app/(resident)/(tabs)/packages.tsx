/**
 * Resident — Paquetes: pending pickups and full history in one place.
 */
import { useCallback, useMemo, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { listMyPackages } from '../../../lib/graphql/operations';
import { isPendingPackage as isPending, packageDelay, packageReceiver } from '../../../lib/packageInfo';
import { colors, fonts, fontSize, radius, spacing, statusConfig } from '../../../lib/theme';
import { DeliveryKeyRequest } from '../../../components/DeliveryKeyRequest';
import { useDeliveryKeys } from '../../../lib/hooks/useDeliveryKeys';
import {
  Badge,
  Card,
  EmptyState,
  FadeIn,
  IconBubble,
  ListItem,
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
  residentName?: string;
  pickupCode: string;
  createdAt: string;
  deliveredAt?: string;
  deliveryMethod?: string | null;
  pickedUpByName?: string | null;
};

const client = generateClient();
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });

export default function ResidentPackages() {
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [items, setItems] = useState<Pkg[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const { asking, saved, reload: reloadKeys } = useDeliveryKeys(!!user?.residentId);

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
    await Promise.all([load(), reloadKeys()]);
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
          ListHeaderComponent={
            tab === 'pending' ? (
              <View style={{ gap: spacing.sm }}>
                {asking.map((k) => <DeliveryKeyRequest key={k.id} request={k} />)}
                <Card padded={false}>
                  <ListItem
                    icon="key"
                    title="Espero un paquete con clave"
                    subtitle={saved.length ? `${saved.length === 1 ? '1 clave lista' : `${saved.length} claves listas`} para la caseta` : 'Déjala lista y no tendrás que bajar'}
                    onPress={() => router.push('/(resident)/delivery-key' as never)}
                  />
                </Card>
              </View>
            ) : undefined
          }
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
              <PackageRow p={item} />
            </FadeIn>
          )}
        />
      )}
    </View>
  );
}

function PackageRow({ p }: { p: Pkg }) {
  const cfg = statusConfig[p.status] ?? statusConfig.RECIBIDO;
  const pending = isPending(p);
  const delivered = p.status === 'ENTREGADO';
  const delay = pending ? packageDelay(p.createdAt) : null;
  const receiver = delivered ? packageReceiver(p) : null;
  const date = pending
    ? `Recibido el ${fmtDate(p.createdAt)}`
    : p.deliveredAt ? `Entregado el ${fmtDate(p.deliveredAt)}` : `Recibido el ${fmtDate(p.createdAt)}`;
  return (
    <PressableScale
      style={styles.row}
      scaleTo={0.985}
      onPress={() => router.push(`/(resident)/${p.id}?buildingId=${p.buildingId}`)}
      accessibilityRole="button"
      accessibilityLabel={[p.carrier ?? 'Paquete', date, delay?.label, receiver && `recibió ${receiver}`, pending && `código ${p.pickupCode}`].filter(Boolean).join(', ')}
    >
      <IconBubble icon={pending ? 'package' : (cfg.icon as any)} color={pending ? colors.primary : cfg.color} bg={pending ? colors.primaryLight : cfg.bg} size={44} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.carrier} numberOfLines={1}>{p.carrier ?? 'Paquete'}</Text>
        <Text style={styles.meta} numberOfLines={1}>{date}</Text>
        {receiver ? <Text style={styles.meta} numberOfLines={1}>Recibió {receiver}</Text> : null}
        {delay ? <View style={styles.badge}><Badge icon="clock" {...delay} /></View> : null}
        {/* Delivered is what history means; anything else still has to say so. */}
        {!pending && !delivered ? <View style={styles.badge}><Badge label={cfg.label} color={cfg.color} bg={cfg.bg} /></View> : null}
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
  badge: { marginTop: 6, alignItems: 'flex-start' },
  code: { backgroundColor: colors.primaryLight, borderRadius: 12, paddingVertical: 6, paddingHorizontal: 9, flexShrink: 0, alignItems: 'center' },
  codeLabel: { fontSize: 11, fontWeight: '800', color: colors.primaryDark, letterSpacing: 1.2 },
  codeValue: { fontFamily: fonts.display, fontSize: 20, color: colors.primaryDark, letterSpacing: 1 },
});
