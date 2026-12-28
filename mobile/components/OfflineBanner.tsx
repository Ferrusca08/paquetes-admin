/**
 * Small floating pill at the top of every guard screen: shows when there is no
 * connection and how many offline records are waiting to be sent. Tapping it
 * opens the list (with the reason for any record the server rejected).
 */
import { useState } from 'react';
import { Alert, View, Text, StyleSheet, Modal, Pressable, ScrollView, ActivityIndicator } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useOffline, syncNow, discardJob, type Job } from '../lib/offline';
import { Button } from './ui';
import { colors, spacing, fontSize, radius } from '../lib/theme';

const JOB_UI: Record<Job['kind'], { icon: keyof typeof Feather.glyphMap; title: string }> = {
  REGISTER: { icon: 'package', title: 'Registro' },
  PICKUP: { icon: 'check-square', title: 'Entrega' },
  VISIT_REDEEM: { icon: 'user-check', title: 'Entrada con pase' },
  VISIT_CHECKIN: { icon: 'user-plus', title: 'Visita' },
  GROUP_ADMIT: { icon: 'users', title: 'Evento' },
  VISIT_CHECKOUT: { icon: 'log-out', title: 'Salida' },
};

const when = (iso: string) =>
  new Date(iso).toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export function OfflineBanner() {
  const insets = useSafeAreaInsets();
  const { online, syncing, pending, failed, jobs } = useOffline();
  const [open, setOpen] = useState(false);

  if (online && pending === 0 && failed === 0) return null;

  const tone = !online ? styles.offline : failed ? styles.failed : styles.sync;
  const text = !online
    ? pending
      ? `Sin conexión · ${pending} por enviar`
      : 'Sin conexión · modo sin internet'
    : syncing
      ? `Enviando ${pending}…`
      : failed
        ? `${failed} registro${failed === 1 ? '' : 's'} con error`
        : `${pending} por enviar`;

  return (
    <>
      <View style={[styles.wrap, { top: insets.top + 6 }]} pointerEvents="box-none">
        <Pressable onPress={() => setOpen(true)} style={[styles.pill, tone]} accessibilityRole="button" accessibilityLabel={text}>
          {syncing ? (
            <ActivityIndicator size="small" color={colors.white} />
          ) : (
            <Feather name={!online ? 'wifi-off' : failed ? 'alert-triangle' : 'upload-cloud'} size={14} color={colors.white} />
          )}
          <Text style={styles.pillText}>{text}</Text>
        </Pressable>
      </View>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} accessibilityLabel="Cerrar" />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }]}>
            <Text style={styles.title}>{online ? 'Registros sin enviar' : 'Sin conexión'}</Text>
            <Text style={styles.sub}>
              {online
                ? 'Se envían solos. Si alguno tiene error, revisa el motivo.'
                : 'Puedes seguir registrando y entregando paquetes y dejando pasar visitas con pase. Todo se enviará solo cuando vuelva la señal. Las entregas sin conexión se confirman con firma.'}
            </Text>
            <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: spacing.sm }}>
              {jobs.length === 0 && <Text style={styles.empty}>Nada pendiente.</Text>}
              {jobs.map((j: Job) => (
                <View key={j.id} style={styles.job}>
                  <Feather
                    name={JOB_UI[j.kind].icon}
                    size={18}
                    color={j.failed ? colors.error : colors.gray500}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.jobTitle}>{JOB_UI[j.kind].title} · {j.label}</Text>
                    <Text style={[styles.jobMeta, j.failed && { color: colors.error }]}>
                      {j.failed ? j.failed : `${when(j.createdAt)} · ${j.attempts ? `${j.attempts} intento${j.attempts === 1 ? '' : 's'}` : 'en espera'}`}
                    </Text>
                  </View>
                  {j.failed && (
                    <Pressable onPress={() => Alert.alert('¿Descartar este registro?', `${JOB_UI[j.kind].title} · ${j.label}. No se enviará y no se puede recuperar.`, [{ text: 'Conservar', style: 'cancel' }, { text: 'Descartar', style: 'destructive', onPress: () => discardJob(j.id) }])} hitSlop={8} style={styles.discard} accessibilityRole="button" accessibilityLabel="Descartar">
                      <Feather name="x" size={18} color={colors.gray500} />
                    </Pressable>
                  )}
                </View>
              ))}
            </ScrollView>
            <View style={{ flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md }}>
              <Button title="Cerrar" variant="secondary" onPress={() => setOpen(false)} style={{ flex: 1 }} />
              {online && pending > 0 && (
                <Button title="Enviar ahora" icon="upload-cloud" onPress={() => syncNow()} loading={syncing} style={{ flex: 1 }} />
              )}
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 50, elevation: 50 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    minHeight: 32,
    borderRadius: radius.full,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  offline: { backgroundColor: colors.gray800 },
  sync: { backgroundColor: colors.primary },
  failed: { backgroundColor: colors.error },
  pillText: { color: colors.white, fontSize: fontSize.sm, fontWeight: '700' },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.overlay },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: spacing.lg },
  title: { fontSize: fontSize.lg, fontWeight: '800', color: colors.gray900 },
  sub: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 4, marginBottom: spacing.md, lineHeight: 20 },
  empty: { color: colors.gray500, fontSize: fontSize.sm },
  job: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.gray50,
  },
  jobTitle: { fontSize: fontSize.sm, fontWeight: '700', color: colors.gray800 },
  jobMeta: { fontSize: fontSize.xs, color: colors.gray500, marginTop: 2 },
  discard: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
});
