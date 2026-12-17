import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  StyleSheet,
  RefreshControl,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { shortName } from '../../lib/onDuty';
import { useAuth } from '../../lib/hooks/useAuth';
import { listPackagesByStatus, searchDeliveredPackages } from '../../lib/graphql/operations';
import { colors, spacing, fontSize, radius, statusConfig } from '../../lib/theme';
import { Segmented, Field, Chip, PressableScale } from '../../components/ui';
import { DeliveryEvidenceSheet, METHOD_LABEL, fullDate, pkgTypeLabel, type DeliveredPkg } from '../../components/DeliveryEvidence';

const TYPE_LABEL: Record<string, string> = { CAJA: 'Caja', SOBRE: 'Sobre', BOLSA: 'Bolsa', OTRO: 'Otro' };
const typeLabel = (t?: string | null, desc?: string | null) =>
  t === 'OTRO' && desc ? desc : t ? TYPE_LABEL[t] ?? '' : '';

type Package = {
  id: string;
  residentName: string;
  towerName?: string;
  unitNumber?: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  packageType?: string;
  packageDescription?: string;
  trackingNumber?: string;
  createdAt: string;
  deliveredAt?: string;
  receivedByName?: string | null;
  deliveredByName?: string | null;
};

const client = generateClient();
// Full history across every status (the active queue lives in the Paquetes tab)
const ALL_STATUSES = ['RECIBIDO', 'NOTIFICADO', 'ENTREGADO', 'DEVUELTO', 'EXPIRADO'] as const;

type Mode = 'delivered' | 'all';
const PERIODS = [
  { days: 0, label: 'Hoy' },
  { days: 7, label: '7 días' },
  { days: 30, label: '30 días' },
  { days: 90, label: '90 días' },
] as const;
const METHODS = [
  { value: '', label: 'Todos' },
  { value: 'CODE', label: 'Código' },
  { value: 'SHARED', label: 'Ficha QR' },
  { value: 'SIGNATURE', label: 'Firma' },
  { value: 'SIGNATURE_NO_CODE', label: 'Sin código' },
  { value: 'OFFLINE_SIGNATURE', label: 'Sin conexión' },
] as const;
/** Local calendar day, as the server reads plain dates in Mexico City time. */
const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export default function GuardHistoryScreen() {
  const [mode, setMode] = useState<Mode>('delivered');
  return (
    <View style={styles.container}>
      <View style={styles.modeBar}>
        <Segmented<Mode>
          options={[
            { value: 'delivered', label: 'Entregas y evidencia' },
            { value: 'all', label: 'Todos los paquetes' },
          ]}
          value={mode}
          onChange={setMode}
        />
      </View>
      {mode === 'delivered' ? <DeliveredSearch /> : <AllPackages />}
    </View>
  );
}

// ─── Entregas: filtros + evidencia ─────────────────────────────────────────

function DeliveredSearch() {
  const { user } = useAuth();
  const [text, setText] = useState('');
  const [days, setDays] = useState<number>(7);
  const [method, setMethod] = useState('');
  const [withEvidence, setWithEvidence] = useState(false);
  const [items, setItems] = useState<DeliveredPkg[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [viewing, setViewing] = useState<DeliveredPkg | null>(null);
  const reqId = useRef(0);

  const load = useCallback(async () => {
    if (!user?.buildingId) return;
    const id = ++reqId.current;
    const today = new Date();
    const filter: Record<string, unknown> = {
      from: ymd(new Date(today.getTime() - days * 86_400_000)),
      to: ymd(today),
    };
    if (text.trim()) filter.text = text.trim();
    if (method) filter.method = method;
    if (withEvidence) filter.withEvidence = true;
    try {
      const r = (await client.graphql({
        query: searchDeliveredPackages,
        variables: { buildingId: user.buildingId, filter },
      })) as { data: { searchDeliveredPackages: DeliveredPkg[] } };
      if (id === reqId.current) setItems(r.data.searchDeliveredPackages);
    } catch {
      if (id === reqId.current) {
        setItems([]);
        Alert.alert('Error', 'No se pudieron cargar las entregas. Revisa tu conexión.');
      }
    }
  }, [user?.buildingId, text, days, method, withEvidence]);

  // Filters apply right away; typing waits a moment so each keystroke isn't a request.
  useEffect(() => {
    setLoading(true);
    const t = setTimeout(() => load().finally(() => setLoading(false)), text ? 400 : 0);
    return () => clearTimeout(t);
  }, [load, text]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const header = (
    <View style={styles.filters}>
      <Field
        label="Buscar"
        icon="search"
        value={text}
        onChangeText={setText}
        placeholder="Depto (Dublin 1003), nombre o guía"
        autoCorrect={false}
        autoCapitalize="words"
        returnKeyType="search"
        clearButtonMode="while-editing"
      />
      <Text style={styles.filterLabel}>Periodo</Text>
      <View style={styles.chips}>
        {PERIODS.map((p) => (
          <Chip key={p.days} label={p.label} selected={days === p.days} onPress={() => setDays(p.days)} />
        ))}
      </View>
      <Text style={styles.filterLabel}>Cómo se entregó</Text>
      <View style={styles.chips}>
        {METHODS.map((m) => (
          <Chip key={m.value || 'all'} label={m.label} selected={method === m.value} onPress={() => setMethod(m.value)} />
        ))}
        <Chip label="Con firma o foto" icon="paperclip" selected={withEvidence} onPress={() => setWithEvidence((v) => !v)} />
      </View>
      {items && items.length > 0 && (
        <Text style={styles.count}>
          {items.length} entrega{items.length === 1 ? '' : 's'}{items.length >= 200 ? ' (las 200 más recientes)' : ''} · toca una para ver la evidencia
        </Text>
      )}
    </View>
  );

  if (!user?.buildingId) {
    return (
      <View style={styles.center}>
        <Feather name="home" size={48} color={colors.gray400} style={styles.emptyIcon} />
        <Text style={styles.emptyTitle}>Sin edificio asignado</Text>
      </View>
    );
  }

  return (
    <>
      <FlatList
        style={styles.container}
        data={items ?? []}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
        ListHeaderComponent={header}
        ListEmptyComponent={
          loading || items === null ? (
            <ActivityIndicator style={{ marginTop: spacing.xl }} color={colors.primary} />
          ) : (
            <View style={styles.emptyBox}>
              <Feather name="inbox" size={40} color={colors.gray400} style={styles.emptyIcon} />
              <Text style={styles.emptyTitle}>Sin entregas</Text>
              <Text style={styles.emptyText}>No hay entregas con estos filtros. Prueba con un periodo más largo.</Text>
            </View>
          )
        }
        renderItem={({ item }) => <DeliveredCard pkg={item} onPress={() => setViewing(item)} />}
      />
      <DeliveryEvidenceSheet pkg={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

function DeliveredCard({ pkg, onPress }: { pkg: DeliveredPkg; onPress: () => void }) {
  const proof = [
    pkg.signatureUrl ? 'Firma' : '',
    pkg.evidencePhotoUrl ? (pkg.deliveryMethod === 'SIGNATURE_NO_CODE' ? 'Identificación' : 'Foto') : '',
  ].filter(Boolean);
  const missing = pkg.signatureMissing || pkg.evidenceMissing;
  return (
    <PressableScale
      onPress={onPress}
      style={styles.card}
      accessibilityRole="button"
      accessibilityLabel={`Ver evidencia: ${pkg.carrier || 'paquete'} para ${pkg.towerName ?? ''} ${pkg.unitNumber ?? ''}, entregado ${fullDate(pkg.deliveredAt)}`}
    >
      <View style={styles.cardHeader}>
        <Text style={styles.residentName} numberOfLines={1}>
          {[pkg.towerName, pkg.unitNumber ? `Depto ${pkg.unitNumber}` : ''].filter(Boolean).join(' · ')}
        </Text>
        <Text style={styles.when}>{fullDate(pkg.deliveredAt)}</Text>
      </View>
      <Text style={styles.meta} numberOfLines={1}>
        {[pkgTypeLabel(pkg.packageType, pkg.packageDescription), pkg.carrier, pkg.trackingNumber].filter(Boolean).join(' · ') || 'Paquete'}
      </Text>
      <Text style={styles.unit} numberOfLines={1}>
        Recibió {pkg.pickedUpByName || (!pkg.deliveryMethod || pkg.deliveryMethod === 'CODE' ? `${pkg.residentName} (código)` : '—')}
      </Text>
      <View style={styles.proofRow}>
        <View style={styles.methodPill}>
          <Text style={styles.methodText}>{METHOD_LABEL[pkg.deliveryMethod || 'CODE'] ?? pkg.deliveryMethod}</Text>
        </View>
        {proof.length > 0 && (
          <View style={styles.proofTag}>
            <Feather name="paperclip" size={12} color={colors.primary} />
            <Text style={styles.proofText}>{proof.join(' + ')}</Text>
          </View>
        )}
        {missing && (
          <View style={[styles.proofTag, { backgroundColor: colors.warningLight }]}>
            <Feather name="alert-triangle" size={12} color={colors.warning} />
            <Text style={[styles.proofText, { color: colors.warning }]}>Falta archivo</Text>
          </View>
        )}
        <Feather name="chevron-right" size={16} color={colors.gray400} style={{ marginLeft: 'auto' }} />
      </View>
      {pkg.deliveredByName ? <Text style={styles.date}>Entregó {shortName(pkg.deliveredByName)}</Text> : null}
    </PressableScale>
  );
}

// ─── Todos los paquetes (cualquier estado) ─────────────────────────────────

function AllPackages() {
  const { user } = useAuth();
  const [packages, setPackages] = useState<Package[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const fetchAll = useCallback(async () => {
    if (!user?.buildingId) return;
    try {
      const results = await Promise.all(
        ALL_STATUSES.map((status) =>
          (
            client.graphql({
              query: listPackagesByStatus,
              variables: { buildingId: user.buildingId, status, limit: 100 },
            }) as Promise<{ data: { listPackagesByStatus: { items: Package[] } } }>
          )
            .then((r) => r.data.listPackagesByStatus.items)
            .catch(() => [] as Package[]),
        ),
      );
      const all = results.flat().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      setPackages(all);
    } catch {
      Alert.alert('Error', 'No se pudo cargar el historial');
    }
  }, [user?.buildingId]);

  useEffect(() => {
    setLoading(true);
    fetchAll().finally(() => setLoading(false));
  }, [fetchAll]);

  const onRefresh = async () => {
    setRefreshing(true);
    await fetchAll();
    setRefreshing(false);
  };

  if (!user?.buildingId) {
    return (
      <View style={styles.center}>
        <Feather name="home" size={48} color={colors.gray400} style={styles.emptyIcon} />
        <Text style={styles.emptyTitle}>Sin edificio asignado</Text>
      </View>
    );
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <FlatList
      style={styles.container}
      data={packages}
      keyExtractor={(item) => item.id}
      contentContainerStyle={packages.length === 0 ? styles.centerContent : styles.list}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
      ListHeaderComponent={
        packages.length > 0 ? (
          <Text style={styles.count}>{packages.length} paquetes en total</Text>
        ) : undefined
      }
      ListEmptyComponent={
        <View style={styles.center}>
          <Feather name="inbox" size={48} color={colors.gray400} style={styles.emptyIcon} />
          <Text style={styles.emptyTitle}>Sin historial</Text>
          <Text style={styles.emptyText}>Aún no se ha registrado ningún paquete.</Text>
        </View>
      }
      renderItem={({ item }) => <HistoryCard pkg={item} />}
    />
  );
}

function HistoryCard({ pkg }: { pkg: Package }) {
  const cfg = statusConfig[pkg.status] ?? statusConfig.RECIBIDO;
  const date = new Date(pkg.deliveredAt ?? pkg.createdAt).toLocaleDateString('es-MX', {
    day: '2-digit', month: 'short', year: 'numeric',
  });
  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <Text style={styles.residentName}>{pkg.residentName}</Text>
        <View style={[styles.badge, { backgroundColor: cfg.bg }]}>
          <Text style={[styles.badgeText, { color: cfg.color }]}>{cfg.label}</Text>
        </View>
      </View>
      <Text style={styles.unit}>
        {[pkg.towerName, pkg.unitNumber ? `Depto ${pkg.unitNumber}` : ''].filter(Boolean).join(' · ')}
      </Text>
      {(pkg.carrier || pkg.packageType) && (
        <Text style={styles.meta}>
          {[typeLabel(pkg.packageType, pkg.packageDescription), pkg.carrier, pkg.trackingNumber].filter(Boolean).join(' · ')}
        </Text>
      )}
      <Text style={styles.date}>
        {pkg.deliveredAt
          ? `Entregado · ${date}${pkg.deliveredByName ? ` · por ${shortName(pkg.deliveredByName)}` : ''}`
          : `Registrado · ${date}${pkg.receivedByName ? ` · recibió ${shortName(pkg.receivedByName)}` : ''}`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray50 },
  modeBar: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.xs, backgroundColor: colors.gray50 },
  filters: { gap: spacing.sm, marginBottom: spacing.sm },
  filterLabel: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  when: { fontSize: fontSize.xs, color: colors.gray500, marginLeft: spacing.sm },
  proofRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.sm, flexWrap: 'wrap' },
  methodPill: { backgroundColor: colors.gray100, borderRadius: radius.full, paddingHorizontal: 10, paddingVertical: 3 },
  methodText: { fontSize: fontSize.xs, color: colors.gray700, fontWeight: '600' },
  proofTag: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: colors.primaryLight, borderRadius: radius.full, paddingHorizontal: 10, paddingVertical: 3 },
  proofText: { fontSize: fontSize.xs, color: colors.primary, fontWeight: '600' },
  emptyBox: { alignItems: 'center', paddingVertical: spacing.xl, paddingHorizontal: spacing.md },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  centerContent: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  list: { padding: spacing.md, gap: spacing.sm },
  count: { fontSize: fontSize.sm, color: colors.gray500, marginBottom: spacing.xs, paddingHorizontal: 2 },
  card: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  cardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  residentName: { fontSize: fontSize.md, fontWeight: '600', color: colors.gray900, flex: 1 },
  badge: { borderRadius: radius.full, paddingHorizontal: 10, paddingVertical: 3, marginLeft: spacing.sm },
  badgeText: { fontSize: fontSize.xs, fontWeight: '600' },
  unit: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 4 },
  meta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  date: { fontSize: fontSize.xs, color: colors.gray400, marginTop: spacing.sm },
  emptyIcon: { fontSize: 48, marginBottom: spacing.md },
  emptyTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.gray700, marginBottom: spacing.sm },
  emptyText: { fontSize: fontSize.base, color: colors.gray500, textAlign: 'center' },
});
