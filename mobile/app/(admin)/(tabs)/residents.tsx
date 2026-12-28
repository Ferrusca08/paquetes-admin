/**
 * Administración — Residentes: who has the app, who was invited and never
 * signed in, and who has no email. Resend the invitation from here.
 */
import { useCallback, useMemo, useState } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl, TextInput, Alert, Linking, ScrollView, Pressable } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { adminListResidents, adminResendInvitation } from '../../../lib/graphql/admin';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';
import { Badge, Chip, EmptyState, PageHeader, SkeletonList, haptic, useTabBarSpace } from '../../../components/ui';
import { BuildingGate, BuildingSwitcher, adminClient, errMsg, useAdminBuilding } from '../../../components/admin/kit';

type Resident = {
  id: string;
  fullName: string;
  phone: string | null;
  email: string | null;
  towerName: string | null;
  unitNumber: string | null;
  appStatus: 'PUSH' | 'ACCOUNT' | 'INVITED' | 'CREATED' | 'NONE' | null;
};

const APP: Record<string, { label: string; color: string; bg: string }> = {
  PUSH: { label: 'Usa la app', color: '#0B6B36', bg: colors.successLight },
  ACCOUNT: { label: 'Cuenta activa', color: '#0B6B36', bg: colors.successLight },
  INVITED: { label: 'Invitado, sin entrar', color: colors.warning, bg: colors.warningLight },
  CREATED: { label: 'Falta invitar', color: colors.warning, bg: colors.warningLight },
  NONE: { label: 'Sin correo', color: colors.gray600, bg: colors.gray100 },
};
const FILTERS = [
  { key: 'ALL', label: 'Todos' },
  { key: 'ACTIVE', label: 'Con app' },
  { key: 'INVITED', label: 'Invitados' },
  { key: 'NONE', label: 'Sin correo' },
] as const;
type Filter = (typeof FILTERS)[number]['key'];
const bucket = (r: Resident): Filter => (r.appStatus === 'PUSH' || r.appStatus === 'ACCOUNT' ? 'ACTIVE' : r.appStatus === 'INVITED' || r.appStatus === 'CREATED' ? 'INVITED' : 'NONE');

export default function AdminResidents() {
  return (
    <BuildingGate>
      <Residents />
    </BuildingGate>
  );
}

function Residents() {
  const { buildingId } = useAdminBuilding();
  const bottom = useTabBarSpace();
  const [items, setItems] = useState<Resident[] | null>(null);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!buildingId) return;
    try {
      const r = (await adminClient.graphql({ query: adminListResidents, variables: { buildingId } })) as { data: { listResidents: { items: Resident[] } } };
      setItems(
        [...r.data.listResidents.items].sort((a, b) =>
          `${a.towerName ?? ''} ${a.unitNumber ?? ''}`.localeCompare(`${b.towerName ?? ''} ${b.unitNumber ?? ''}`, 'es', { numeric: true }),
        ),
      );
    } catch (e) {
      setItems((prev) => prev ?? []);
      Alert.alert('No se pudieron cargar los residentes', errMsg(e));
    }
  }, [buildingId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const resend = (r: Resident) =>
    Alert.alert('Reenviar invitación', `Le enviaremos a ${r.email} un correo con su usuario y una contraseña temporal nueva.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Reenviar',
        onPress: async () => {
          if (!buildingId) return;
          setSending(r.id);
          try {
            await adminClient.graphql({ query: adminResendInvitation, variables: { buildingId, residentId: r.id } });
            haptic('success');
            Alert.alert('Invitación enviada', `Revisa con ${r.fullName.split(' ')[0]} su bandeja de entrada y spam.`);
          } catch (e) {
            haptic('error');
            Alert.alert('No se pudo reenviar', errMsg(e));
          } finally {
            setSending(null);
          }
        },
      },
    ]);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { ALL: items?.length ?? 0, ACTIVE: 0, INVITED: 0, NONE: 0 };
    items?.forEach((r) => c[bucket(r)]++);
    return c;
  }, [items]);
  const term = search.trim().toLowerCase();
  const list = (items ?? []).filter(
    (r) =>
      (filter === 'ALL' || bucket(r) === filter) &&
      (!term || `${r.fullName} ${r.towerName ?? ''} ${r.unitNumber ?? ''} ${r.email ?? ''}`.toLowerCase().includes(term)),
  );
  const pct = counts.ALL ? Math.round((counts.ACTIVE / counts.ALL) * 100) : 0;

  return (
    <View style={styles.flex}>
      <PageHeader
        title="Residentes"
        subtitle={items ? `${counts.ACTIVE} de ${counts.ALL} con la app (${pct}%)` : undefined}
        right={<BuildingSwitcher />}
      />
      <View style={styles.top}>
        <View style={styles.search}>
          <Feather name="search" size={16} color={colors.gray400} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Buscar nombre, depto o correo"
            placeholderTextColor={colors.gray400}
            style={styles.searchInput}
            accessibilityLabel="Buscar residente"
            returnKeyType="search"
            autoCorrect={false}
          />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {FILTERS.map((f) => (
            <Chip key={f.key} label={`${f.label} ${counts[f.key]}`} selected={filter === f.key} onPress={() => setFilter(f.key)} />
          ))}
        </ScrollView>
      </View>
      {items === null ? (
        <View style={{ padding: spacing.md }}>
          <SkeletonList rows={6} />
        </View>
      ) : (
        <FlatList
          data={list}
          keyExtractor={(r) => r.id}
          contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: bottom, flexGrow: 1 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={<EmptyState icon="users" title="Sin resultados" text={items.length ? 'Prueba con otra búsqueda o filtro.' : 'Carga a tus residentes desde el panel web.'} />}
          ItemSeparatorComponent={() => <View style={{ height: spacing.sm }} />}
          renderItem={({ item: r }) => {
            const st = APP[r.appStatus ?? 'NONE'] ?? APP.NONE;
            const where = [r.towerName, r.unitNumber && `Depto ${r.unitNumber}`].filter(Boolean).join(' · ');
            return (
              <View style={styles.row}>
                <View style={styles.avatar}>
                  <Text style={styles.avatarText}>{(r.fullName.trim()[0] ?? '?').toUpperCase()}</Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.name} numberOfLines={1}>{r.fullName}</Text>
                  <Text style={styles.meta} numberOfLines={1}>{where || 'Sin unidad'}</Text>
                  <View style={{ flexDirection: 'row', marginTop: 6 }}>
                    <Badge label={st.label} color={st.color} bg={st.bg} />
                  </View>
                </View>
                <View style={styles.actions}>
                  {r.appStatus === 'INVITED' || r.appStatus === 'CREATED' ? (
                    <Pressable
                      onPress={() => resend(r)}
                      disabled={sending === r.id}
                      style={({ pressed }) => [styles.action, pressed && { opacity: 0.7 }]}
                      accessibilityRole="button"
                      accessibilityLabel={`${r.appStatus === 'CREATED' ? 'Enviar' : 'Reenviar'} invitación a ${r.fullName}`}
                    >
                      <Feather name={sending === r.id ? 'loader' : 'send'} size={17} color={colors.primary} />
                    </Pressable>
                  ) : null}
                  {r.phone ? (
                    <Pressable
                      onPress={() => Linking.openURL(`tel:${r.phone}`)}
                      style={({ pressed }) => [styles.action, pressed && { opacity: 0.7 }]}
                      accessibilityRole="button"
                      accessibilityLabel={`Llamar a ${r.fullName}`}
                    >
                      <Feather name="phone" size={17} color={colors.primary} />
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  top: { paddingHorizontal: spacing.md, paddingBottom: spacing.sm, gap: spacing.sm },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.surface, borderRadius: radius.md, paddingHorizontal: 12, minHeight: 46, borderWidth: 1, borderColor: colors.border },
  searchInput: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 10 },
  chips: { gap: 8, paddingVertical: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.surface, borderRadius: radius.lg, padding: 12 },
  avatar: { width: 42, height: 42, borderRadius: 21, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: colors.primaryDark, fontWeight: '800', fontSize: fontSize.md },
  name: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  actions: { flexDirection: 'row', gap: 6 },
  action: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
});
