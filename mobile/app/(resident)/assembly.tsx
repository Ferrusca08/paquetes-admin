/**
 * Resident — one assembly: agenda, quorum, voting (one vote per unit per item,
 * changeable while voting is open) and final results once closed.
 */
import { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../lib/hooks/useAuth';
import { castVote, checkInAssembly, getAssembly, getAssemblyResults } from '../../lib/graphql/operations';
import { Badge, Button, Card, EmptyState, FadeIn, PressableScale, SectionHeader, SkeletonList, haptic, useTabBarSpace } from '../../components/ui';
import { colors, fonts, fontSize, radius, spacing } from '../../lib/theme';
import { ASSEMBLY_STATUS, fmtWhen } from './assemblies';

type Option = { id: string; label: string };
type Item = { id: string; title: string; description?: string | null; majority: 'SIMPLE' | 'CALIFICADA'; options: Option[] };
type Assembly = {
  id: string;
  title: string;
  type: 'ORDINARIA' | 'EXTRAORDINARIA';
  status: 'CONVOCADA' | 'ABIERTA' | 'CERRADA';
  scheduledAt: string;
  location?: string | null;
  description?: string | null;
  quorumRequired: number;
  agenda: Item[];
  myVotes?: { itemId: string; optionId: string }[] | null;
  myAttendance?: boolean | null;
};
type OptionResult = { optionId: string; label: string; votes: number; weight: number; pctOfCast: number };
type ItemResult = { itemId: string; castUnits: number; winnerOptionId?: string | null; winnerLabel?: string | null; decided: boolean; options: OptionResult[] };
type Results = {
  weighting: 'INDIVISO' | 'EQUAL';
  totalUnits: number;
  presentUnits: number;
  presentWeight: number;
  quorumRequired: number;
  quorumReached: boolean;
  final: boolean;
  items: ItemResult[];
};

const client = generateClient();
const pct = (n: number) => `${(Math.round(n * 10) / 10).toLocaleString('es-MX')}%`;
const errMsg = (e: any, fallback: string) => e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ])/, '') || fallback;

function Bar({ value, color }: { value: number; color: string }) {
  return (
    <View style={styles.barTrack}>
      <View style={[styles.barFill, { width: `${Math.max(0, Math.min(100, value))}%`, backgroundColor: color }]} />
    </View>
  );
}

export default function AssemblyScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  const [a, setA] = useState<Assembly | null>(null);
  const [r, setR] = useState<Results | null>(null);
  const [error, setError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [voting, setVoting] = useState<string | null>(null); // "<itemId>:<optionId>"
  const [checkingIn, setCheckingIn] = useState(false);

  const load = useCallback(async () => {
    if (!user?.buildingId || !id) return;
    try {
      const vars = { buildingId: user.buildingId, id };
      const [ga, gr] = (await Promise.all([
        client.graphql({ query: getAssembly, variables: vars }),
        client.graphql({ query: getAssemblyResults, variables: vars }),
      ])) as [{ data: { getAssembly: Assembly } }, { data: { getAssemblyResults: Results } }];
      setA(ga.data.getAssembly);
      setR(gr.data.getAssemblyResults);
      setError(false);
    } catch {
      setError(true);
    }
  }, [user?.buildingId, id]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const myVote = (itemId: string) => a?.myVotes?.find((v) => v.itemId === itemId)?.optionId;

  const vote = (item: Item, opt: Option) => {
    if (!a || a.status !== 'ABIERTA' || myVote(item.id) === opt.id) return;
    haptic('select');
    const changing = !!myVote(item.id);
    Alert.alert(changing ? 'Cambiar voto' : 'Confirmar voto', `${item.title}\n\nTu voto: “${opt.label}”`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: changing ? 'Cambiar' : 'Votar',
        onPress: async () => {
          setVoting(`${item.id}:${opt.id}`);
          try {
            await client.graphql({ query: castVote, variables: { input: { assemblyId: a.id, itemId: item.id, optionId: opt.id } } });
            haptic('success');
            setA((x) =>
              x && {
                ...x,
                myAttendance: true,
                myVotes: [...(x.myVotes ?? []).filter((v) => v.itemId !== item.id), { itemId: item.id, optionId: opt.id }],
              },
            );
            load();
          } catch (e) {
            haptic('error');
            Alert.alert('No se registró tu voto', errMsg(e, 'Intenta de nuevo.'));
          } finally {
            setVoting(null);
          }
        },
      },
    ]);
  };

  const checkIn = async () => {
    if (!a) return;
    setCheckingIn(true);
    try {
      await client.graphql({ query: checkInAssembly, variables: { assemblyId: a.id } });
      haptic('success');
      setA((x) => x && { ...x, myAttendance: true });
      load();
    } catch (e) {
      Alert.alert('Error', errMsg(e, 'No se pudo registrar tu asistencia.'));
    } finally {
      setCheckingIn(false);
    }
  };

  if (error && !a) {
    return (
      <View style={[styles.container, { justifyContent: 'center' }]}>
        <EmptyState icon="wifi-off" title="No se pudo cargar" text="Revisa tu conexión." action="Reintentar" onAction={load} />
      </View>
    );
  }
  if (!a || !r) {
    return (
      <View style={[styles.container, styles.content]}>
        <SkeletonList rows={4} />
      </View>
    );
  }

  const st = ASSEMBLY_STATUS[a.status];
  const open = a.status === 'ABIERTA';
  const closed = a.status === 'CERRADA';
  const votedCount = a.agenda.filter((i) => myVote(i.id)).length;

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: bottom }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
    >
      <FadeIn>
        <Card>
          <View style={{ flexDirection: 'row', marginBottom: spacing.sm }}>
            <Badge label={st.label} color={st.color} bg={st.bg} icon={st.icon} />
          </View>
          <Text style={styles.title}>{a.title}</Text>
          <Text style={styles.meta}>
            Asamblea {a.type === 'EXTRAORDINARIA' ? 'extraordinaria' : 'ordinaria'} · {fmtWhen(a.scheduledAt)}
            {a.location ? ` · ${a.location}` : ''}
          </Text>
          {!!a.description && <Text style={styles.desc}>{a.description}</Text>}
        </Card>
      </FadeIn>

      {/* Quorum */}
      {a.status !== 'CONVOCADA' && (
        <FadeIn index={1}>
          <Card>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Quórum</Text>
              <Text style={[styles.quorumState, { color: r.quorumReached ? colors.success : colors.warning }]}>
                {r.quorumReached ? 'Alcanzado' : 'Aún sin quórum'}
              </Text>
            </View>
            <Bar value={r.presentWeight} color={r.quorumReached ? colors.success : colors.warning} />
            <Text style={styles.small}>
              {pct(r.presentWeight)} presente de {pct(r.quorumRequired)} requerido · {r.presentUnits} de {r.totalUnits} departamentos
            </Text>
          </Card>
        </FadeIn>
      )}

      {a.status === 'CONVOCADA' && (
        <View style={styles.notice} accessibilityLiveRegion="polite">
          <Feather name="clock" size={16} color={colors.primary} />
          <Text style={styles.noticeText}>La votación todavía no abre. Te avisaremos con una notificación cuando puedas votar.</Text>
        </View>
      )}

      {open && (
        <View style={[styles.notice, { backgroundColor: colors.successLight }]}>
          <Feather name="check-square" size={16} color={colors.success} />
          <Text style={[styles.noticeText, { color: colors.gray800 }]}>
            {votedCount === a.agenda.length
              ? 'Ya votaste en todos los puntos. Puedes cambiar tu voto mientras la votación siga abierta.'
              : `Votaste en ${votedCount} de ${a.agenda.length} puntos. Toca una opción para votar.`}
          </Text>
        </View>
      )}

      {open && !a.myAttendance && (
        <Button title="Registrar mi asistencia" icon="user-check" variant="secondary" onPress={checkIn} loading={checkingIn} />
      )}

      <SectionHeader title="Orden del día" />
      {a.agenda.map((item, ix) => {
        const res = r.items.find((x) => x.itemId === item.id);
        const mine = myVote(item.id);
        return (
          <FadeIn key={item.id} index={ix + 2}>
            <Card>
              <Text style={styles.itemTitle}>
                {ix + 1}. {item.title}
              </Text>
              {!!item.description && <Text style={styles.desc}>{item.description}</Text>}
              <Text style={styles.small}>
                {item.majority === 'CALIFICADA' ? 'Requiere mayoría calificada (75% del total)' : 'Se decide por mayoría simple'}
              </Text>

              <View style={{ gap: spacing.sm, marginTop: spacing.md }}>
                {item.options.map((o) => {
                  const selected = mine === o.id;
                  const busy = voting === `${item.id}:${o.id}`;
                  const or = res?.options.find((x) => x.optionId === o.id);
                  const winner = closed && res?.winnerOptionId === o.id;
                  if (closed && or) {
                    return (
                      <View key={o.id} style={{ gap: 4 }}>
                        <View style={styles.rowBetween}>
                          <Text style={[styles.optLabel, winner && { fontFamily: fonts.displayBold }]}>
                            {o.label}
                            {selected ? '  · tu voto' : ''}
                          </Text>
                          <Text style={styles.small}>
                            {or.votes} · {pct(or.weight)}
                          </Text>
                        </View>
                        <Bar value={or.weight} color={winner ? (res?.decided ? colors.success : colors.warning) : colors.gray300} />
                      </View>
                    );
                  }
                  return (
                    <PressableScale
                      key={o.id}
                      onPress={() => vote(item, o)}
                      disabled={!open || !!voting}
                      style={[styles.option, selected && styles.optionSelected, !open && !selected && { opacity: 0.6 }]}
                      accessibilityRole="radio"
                      accessibilityState={{ selected, disabled: !open }}
                      accessibilityLabel={`${o.label}${selected ? ', tu voto' : ''}`}
                    >
                      <View style={[styles.radio, selected && styles.radioOn]}>{selected && <Feather name="check" size={14} color={colors.white} />}</View>
                      <Text style={[styles.optLabel, selected && { color: colors.primaryDark, fontFamily: fonts.displayBold }]}>{o.label}</Text>
                      {busy && <ActivityIndicator size="small" color={colors.primary} />}
                    </PressableScale>
                  );
                })}
              </View>

              {closed && res && (
                <View style={[styles.verdict, { backgroundColor: res.decided ? colors.successLight : colors.gray100 }]}>
                  <Feather name={res.decided ? 'check-circle' : 'minus-circle'} size={16} color={res.decided ? colors.success : colors.gray500} />
                  <Text style={styles.verdictText}>
                    {res.decided ? `Aprobado: ${res.winnerLabel}` : res.winnerLabel ? `Sin mayoría suficiente (más votada: ${res.winnerLabel})` : 'Sin decisión'}
                  </Text>
                </View>
              )}
            </Card>
          </FadeIn>
        );
      })}

      {closed && (
        <Text style={[styles.small, { textAlign: 'center', marginTop: spacing.sm }]}>
          {r.weighting === 'INDIVISO' ? 'Resultados ponderados por indiviso.' : 'Un departamento, un voto.'} El acta la emite la administración.
        </Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, gap: spacing.sm },
  title: { fontFamily: fonts.display, fontSize: fontSize.lg, color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4 },
  desc: { fontSize: fontSize.sm, color: colors.gray700, marginTop: spacing.sm, lineHeight: 20 },
  cardTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.base, color: colors.text },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  quorumState: { fontSize: fontSize.sm, fontWeight: '700' },
  small: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 6 },
  barTrack: { height: 8, backgroundColor: colors.gray100, borderRadius: radius.full, overflow: 'hidden', marginTop: spacing.sm },
  barFill: { height: '100%', borderRadius: radius.full },
  notice: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'flex-start',
    backgroundColor: colors.primaryLight,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  noticeText: { flex: 1, fontSize: fontSize.sm, color: colors.gray800, lineHeight: 20 },
  itemTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 52,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.white,
  },
  optionSelected: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: colors.gray300,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  optLabel: { flex: 1, fontSize: fontSize.base, color: colors.text },
  verdict: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', borderRadius: radius.md, padding: spacing.md, marginTop: spacing.md },
  verdictText: { flex: 1, fontSize: fontSize.sm, color: colors.gray800, fontWeight: '600' },
});
