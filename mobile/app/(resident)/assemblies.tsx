/**
 * Resident — Asambleas: convocations, open votes and past results.
 */
import { useCallback, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../lib/hooks/useAuth';
import { listAssemblies } from '../../lib/graphql/operations';
import { Badge, Card, EmptyState, FadeIn, ListItem, SectionHeader, SkeletonList, useTabBarSpace } from '../../components/ui';
import { colors, fontSize, spacing } from '../../lib/theme';

export type AssemblySummary = {
  id: string;
  title: string;
  type: 'ORDINARIA' | 'EXTRAORDINARIA';
  status: 'CONVOCADA' | 'ABIERTA' | 'CERRADA';
  scheduledAt: string;
  location?: string | null;
  agenda: { id: string }[];
};

export const ASSEMBLY_STATUS = {
  CONVOCADA: { label: 'Convocada', color: colors.primary, bg: colors.primaryLight, icon: 'calendar' as const },
  ABIERTA: { label: 'Votación abierta', color: colors.success, bg: colors.successLight, icon: 'check-square' as const },
  CERRADA: { label: 'Cerrada', color: colors.gray600, bg: colors.gray100, icon: 'archive' as const },
};

export const fmtWhen = (d: string) =>
  new Date(d).toLocaleString('es-MX', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

const client = generateClient();

export default function AssembliesScreen() {
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  const [items, setItems] = useState<AssemblySummary[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!user?.buildingId) return;
    try {
      const r = (await client.graphql({ query: listAssemblies, variables: { buildingId: user.buildingId } })) as {
        data: { listAssemblies: AssemblySummary[] };
      };
      setItems(r.data.listAssemblies);
    } catch {
      setItems((x) => x ?? []);
    }
  }, [user?.buildingId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const active = (items ?? []).filter((a) => a.status !== 'CERRADA');
  const past = (items ?? []).filter((a) => a.status === 'CERRADA');

  const row = (a: AssemblySummary, last: boolean, showBadge: boolean) => {
    const st = ASSEMBLY_STATUS[a.status];
    return (
      <View key={a.id} style={!last && styles.rowBorder}>
        <ListItem
          icon={st.icon}
          iconColor={st.color}
          iconBg={st.bg}
          title={a.title}
          subtitle={`${a.type === 'EXTRAORDINARIA' ? 'Extraordinaria' : 'Ordinaria'} · ${fmtWhen(a.scheduledAt)} · ${a.agenda.length} punto${a.agenda.length === 1 ? '' : 's'}`}
          onPress={() => router.navigate({ pathname: '/(resident)/assembly', params: { id: a.id } })}
          accessibilityLabel={`${a.title}, ${st.label}`}
        />
        {showBadge && (
          <View style={styles.badgeRow}>
            <Badge label={st.label} color={st.color} bg={st.bg} />
          </View>
        )}
      </View>
    );
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: bottom }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
    >
      <Text style={styles.intro}>
        Vota desde aquí en las asambleas del condominio. Tu voto cuenta según el indiviso de tu departamento.
      </Text>
      {items === null ? (
        <SkeletonList rows={3} />
      ) : items.length === 0 ? (
        <EmptyState icon="check-square" title="Sin asambleas" text="Cuando la administración convoque una asamblea te llegará una notificación." />
      ) : (
        <>
          {active.length > 0 && (
            <>
              <SectionHeader title="Próximas y en curso" />
              <FadeIn>
                <Card padded={false}>{active.map((a, i) => row(a, i === active.length - 1, true))}</Card>
              </FadeIn>
            </>
          )}
          {past.length > 0 && (
            <>
              <SectionHeader title="Anteriores" />
              <FadeIn index={1}>
                <Card padded={false}>{past.map((a, i) => row(a, i === past.length - 1, false))}</Card>
              </FadeIn>
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, gap: spacing.xs },
  intro: { fontSize: fontSize.sm, color: colors.textMuted, lineHeight: 20, marginBottom: spacing.xs },
  rowBorder: { borderBottomWidth: 1, borderBottomColor: colors.gray100 },
  badgeRow: { paddingLeft: 72, paddingBottom: spacing.sm, marginTop: -6, flexDirection: 'row' },
});
