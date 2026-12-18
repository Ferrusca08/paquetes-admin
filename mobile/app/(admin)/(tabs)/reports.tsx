/**
 * Administración — Incidencias: residents' reports with their photos; resolve or reopen.
 */
import { useCallback, useMemo, useState } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl, Alert } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { adminListReports, adminSetReportStatus } from '../../../lib/graphql/admin';
import { colors, spacing, fontSize } from '../../../lib/theme';
import { Badge, Button, Card, EmptyState, FadeIn, PageHeader, Segmented, SkeletonList, haptic, useTabBarSpace } from '../../../components/ui';
import { PhotoThumbs } from '../../../components/PhotoStrip';
import { BuildingGate, BuildingSwitcher, adminClient, errMsg, useAdminBuilding } from '../../../components/admin/kit';

type Report = {
  id: string;
  residentName: string | null;
  towerName: string | null;
  unitNumber: string | null;
  category: string;
  description: string;
  status: 'OPEN' | 'RESOLVED';
  createdAt: string;
  resolvedAt: string | null;
  photoUrls?: string[] | null;
};

const ago = (iso: string) => {
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  if (d <= 0) return 'hoy';
  if (d === 1) return 'ayer';
  if (d < 30) return `hace ${d} días`;
  return new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });
};

export default function AdminReports() {
  return (
    <BuildingGate>
      <Reports />
    </BuildingGate>
  );
}

function Reports() {
  const { buildingId } = useAdminBuilding();
  const bottom = useTabBarSpace();
  const [items, setItems] = useState<Report[] | null>(null);
  const [filter, setFilter] = useState<'OPEN' | 'RESOLVED'>('OPEN');
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!buildingId) return;
    try {
      const r = (await adminClient.graphql({ query: adminListReports, variables: { buildingId } })) as { data: { listReports: { items: Report[] } } };
      setItems(r.data.listReports.items);
    } catch (e) {
      setItems((prev) => prev ?? []);
      Alert.alert('No se pudieron cargar las incidencias', errMsg(e));
    }
  }, [buildingId]);

  useFocusEffect(useCallback(() => { setItems(null); load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const setStatus = async (r: Report, status: Report['status']) => {
    if (!buildingId) return;
    setBusy(r.id);
    try {
      await adminClient.graphql({ query: adminSetReportStatus, variables: { buildingId, reportId: r.id, status } });
      haptic('success');
      setItems((list) => list?.map((x) => (x.id === r.id ? { ...x, status, resolvedAt: status === 'RESOLVED' ? new Date().toISOString() : null } : x)) ?? list);
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo actualizar', errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  const counts = useMemo(
    () => ({ OPEN: items?.filter((r) => r.status !== 'RESOLVED').length ?? 0, RESOLVED: items?.filter((r) => r.status === 'RESOLVED').length ?? 0 }),
    [items],
  );
  const list = (items ?? []).filter((r) => (filter === 'OPEN' ? r.status !== 'RESOLVED' : r.status === 'RESOLVED'));

  return (
    <View style={styles.flex}>
      <PageHeader title="Incidencias" subtitle="Reportes de los residentes" right={<BuildingSwitcher />} />
      <View style={styles.seg}>
        <Segmented
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'OPEN', label: 'Abiertas', count: counts.OPEN },
            { value: 'RESOLVED', label: 'Resueltas', count: counts.RESOLVED },
          ]}
        />
      </View>
      {items === null ? (
        <View style={{ padding: spacing.md }}>
          <SkeletonList rows={4} />
        </View>
      ) : (
        <FlatList
          data={list}
          keyExtractor={(r) => r.id}
          contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: bottom, gap: spacing.sm, flexGrow: 1 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={
            <EmptyState
              icon={filter === 'OPEN' ? 'check-circle' : 'inbox'}
              title={filter === 'OPEN' ? 'Todo en orden' : 'Sin incidencias resueltas'}
              text={filter === 'OPEN' ? 'No hay incidencias abiertas en este edificio.' : 'Las incidencias que resuelvas aparecerán aquí.'}
            />
          }
          renderItem={({ item: r, index }) => {
            const done = r.status === 'RESOLVED';
            const where = [r.towerName, r.unitNumber && `Depto ${r.unitNumber}`].filter(Boolean).join(' · ');
            return (
              <FadeIn index={Math.min(index, 6)}>
                <Card>
                  <View style={styles.head}>
                    <Text style={styles.cat} numberOfLines={1}>{r.category}</Text>
                    <Badge
                      label={done ? 'Resuelta' : 'Abierta'}
                      color={done ? '#0B6B36' : colors.warning}
                      bg={done ? colors.successLight : colors.warningLight}
                    />
                  </View>
                  <Text style={styles.who} numberOfLines={1}>
                    {r.residentName ?? 'Residente'}{where ? ` · ${where}` : ''} · {ago(r.createdAt)}
                  </Text>
                  <Text style={styles.desc}>{r.description}</Text>
                  {r.photoUrls?.length ? (
                    <View style={{ marginTop: spacing.sm }}>
                      <PhotoThumbs urls={r.photoUrls} size={76} />
                    </View>
                  ) : null}
                  <Button
                    title={done ? 'Reabrir' : 'Marcar como resuelta'}
                    icon={done ? 'rotate-ccw' : 'check'}
                    variant={done ? 'ghost' : 'secondary'}
                    size="md"
                    loading={busy === r.id}
                    onPress={() => setStatus(r, done ? 'OPEN' : 'RESOLVED')}
                    accessibilityLabel={`${done ? 'Reabrir' : 'Marcar como resuelta'}: ${r.category} de ${r.residentName ?? 'residente'}`}
                    style={{ marginTop: spacing.md }}
                  />
                </Card>
              </FadeIn>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  seg: { paddingHorizontal: spacing.md, paddingBottom: spacing.md, paddingTop: spacing.xs },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  cat: { fontSize: fontSize.md, fontWeight: '800', color: colors.text, flexShrink: 1 },
  who: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 4 },
  desc: { fontSize: fontSize.base, color: colors.gray700, marginTop: spacing.sm, lineHeight: 21 },
});
