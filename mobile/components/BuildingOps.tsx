import { useState, useCallback } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Linking } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { getOnDuty, listServiceSchedules, listMaintenance } from '../lib/graphql/operations';
import { colors, spacing, fontSize, radius } from '../lib/theme';

type Duty = { id: string; personName: string; role: string; phone: string | null; startTime: string; endTime: string };
type Service = { id: string; title: string; days: number[]; startTime: string; endTime: string | null; notes: string | null };
type Job = { id: string; title: string; area: string | null; status: string; scheduledDate: string; scheduledTime: string | null };

const client = generateClient();
const ROLE: Record<string, string> = {
  GUARD: 'Guardia', CLEANING: 'Limpieza', MAINTENANCE: 'Mantenimiento',
  CONCIERGE: 'Conserje', ADMINISTRATION: 'Administración', OTHER: 'Personal',
};
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

function daysTxt(days: number[]) {
  const s = new Set(days);
  if (s.size === 7) return 'Todos los días';
  if (s.size === 5 && [1, 2, 3, 4, 5].every((d) => s.has(d))) return 'Lun a Vie';
  return WEEK.filter((d) => s.has(d)).map((d) => SHORT[d]).join(' · ');
}
const hours = (a: string, b: string | null) => (b ? `${a}–${b}` : `desde ${a}`);
const fmtDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'short', day: '2-digit', month: 'short' });

export default function BuildingOps({ buildingId }: { buildingId: string }) {
  const [duty, setDuty] = useState<Duty[]>([]);
  const [services, setServices] = useState<Service[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const [d, s, m] = (await Promise.all([
        client.graphql({ query: getOnDuty, variables: { buildingId } }),
        client.graphql({ query: listServiceSchedules, variables: { buildingId } }),
        client.graphql({ query: listMaintenance, variables: { buildingId } }),
      ])) as [
        { data: { getOnDuty: Duty[] } },
        { data: { listServiceSchedules: { items: Service[] } } },
        { data: { listMaintenance: { items: Job[] } } },
      ];
      setDuty(d.data.getOnDuty || []);
      setServices(s.data.listServiceSchedules.items || []);
      setJobs(m.data.listMaintenance.items || []);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [buildingId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (failed) return null;
  const today = new Date().getDay();

  return (
    <View>
      <View style={styles.sectionRow}>
        <Feather name="shield" size={18} color={colors.gray800} />
        <Text style={styles.section}>En turno ahora</Text>
      </View>
      {duty.length === 0 ? (
        <Text style={styles.empty}>No hay personal registrado en turno en este momento.</Text>
      ) : (
        duty.map((p) => (
          <View key={p.id} style={[styles.card, styles.row]}>
            <View style={styles.dot} />
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>{p.personName}</Text>
              <Text style={styles.meta}>{ROLE[p.role] ?? p.role} · {hours(p.startTime, p.endTime)}</Text>
            </View>
            {p.phone ? (
              <TouchableOpacity
                style={styles.callBtn}
                onPress={() => Linking.openURL(`tel:${p.phone!.replace(/[^\d+]/g, '')}`)}
                accessibilityLabel={`Llamar a ${p.personName}`}
              >
                <Feather name="phone" size={18} color={colors.primary} />
              </TouchableOpacity>
            ) : null}
          </View>
        ))
      )}

      {services.length > 0 && (
        <>
          <View style={styles.sectionRow}>
            <Feather name="calendar" size={18} color={colors.gray800} />
            <Text style={styles.section}>Servicios del edificio</Text>
          </View>
          {services.map((s) => {
            const isToday = s.days.includes(today);
            return (
              <View key={s.id} style={[styles.card, isToday && styles.cardToday]}>
                <View style={styles.row}>
                  <Text style={[styles.title, { flex: 1 }]}>{s.title}</Text>
                  {isToday && (
                    <View style={styles.todayBadge}>
                      <Text style={styles.todayText}>Hoy</Text>
                    </View>
                  )}
                </View>
                <Text style={styles.meta}>{daysTxt(s.days)} · {hours(s.startTime, s.endTime)}</Text>
                {s.notes ? <Text style={styles.notes}>{s.notes}</Text> : null}
              </View>
            );
          })}
        </>
      )}

      {jobs.length > 0 && (
        <>
          <View style={styles.sectionRow}>
            <Feather name="tool" size={18} color={colors.gray800} />
            <Text style={styles.section}>Mantenimiento programado</Text>
          </View>
          {jobs.map((j) => (
            <View key={j.id} style={styles.card}>
              <Text style={styles.title}>{j.title}</Text>
              <Text style={styles.meta}>
                {fmtDate(j.scheduledDate)}
                {j.scheduledTime ? ` · ${j.scheduledTime}` : ''}
                {j.area ? ` · ${j.area}` : ''}
                {j.status === 'IN_PROGRESS' ? ' · en proceso' : ''}
              </Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  sectionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.lg, marginBottom: spacing.sm },
  section: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray800 },
  empty: { color: colors.gray400, fontSize: fontSize.sm },
  card: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    marginBottom: spacing.sm, borderWidth: 1, borderColor: colors.gray200,
  },
  cardToday: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.success },
  title: { fontSize: fontSize.base, fontWeight: '700', color: colors.gray900 },
  meta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  notes: { fontSize: fontSize.sm, color: colors.gray700, marginTop: 6 },
  callBtn: {
    width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.primaryLight,
  },
  todayBadge: { backgroundColor: colors.primary, borderRadius: radius.full, paddingHorizontal: 10, paddingVertical: 3 },
  todayText: { color: colors.white, fontSize: fontSize.xs, fontWeight: '700' },
});
