/**
 * Guard — Inicio (caseta)
 *
 * The shift at a glance: packages waiting to be handed over, visitors inside,
 * deliveries today; big shortcuts to the four daily tasks; and the units
 * that must be told by intercom.
 */
import { useCallback, useState } from 'react';
import { Feather } from '@expo/vector-icons';
import { ActivityIndicator, Alert, Linking, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useModules } from '../../../lib/hooks/useModules';
import { clearOnDuty, requestOnDutyPicker, shortName, useOnDuty } from '../../../lib/onDuty';
import { getBuilding, listActiveVisits, listForgottenPackages, listPackagesByStatus, listPackagesToNotice, markPackageNoticed, markPackageReturned } from '../../../lib/graphql/operations';
import { colors, fonts, fontSize, radius, spacing, statusConfig } from '../../../lib/theme';
import { BigAction } from '../../../components/flow';
import { hasWhatsApp, openWhatsApp, packageMessage } from '../../../lib/whatsapp';
import {
  Badge,
  EmptyState,
  GlassStat,
  HeroHeader,
  IconButton,
  PressableScale,
  SectionHeader,
  useTabBarSpace, KeyboardAwareScrollView } from '../../../components/ui';

type Pkg = {
  id: string;
  residentName: string;
  recipientName?: string;
  towerName?: string;
  unitNumber?: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  trackingNumber?: string;
  createdAt: string;
  deliveredAt?: string;
};

type Notice = {
  package: { id: string; unitId: string; residentName: string; recipientName?: string | null; towerName?: string | null; unitNumber?: string | null; carrier?: string | null; createdAt: string };
  residentPhone?: string | null;
  daysWaiting: number;
  reminder: boolean;
};
type Forgotten = {
  package: { id: string; residentName: string; recipientName?: string | null; towerName?: string | null; unitNumber?: string | null; carrier?: string | null; trackingNumber?: string | null; createdAt: string };
  daysWaiting: number;
  stage: 'RECORDATORIO' | 'ADMINISTRACION' | 'POR_DEVOLVER';
  returnDate: string;
  reminderCount: number;
  residentPhone?: string | null;
  residentHasApp: boolean;
};
const fmtDay = (ymd: string) =>
  new Date(`${ymd}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' });
const RETURN_REASONS = ['Nadie lo recogió en 30 días', 'El residente lo rechazó', 'Domicilio equivocado'];
type NoticeGroup = { unitId: string; label: string; name: string; phone?: string | null; ids: string[]; carriers: string[]; days: number; reminder: boolean };

const client = generateClient();
const isToday = (iso?: string) => !!iso && new Date(iso).toDateString() === new Date().toDateString();
export default function GuardHome() {
  const { user, signOut } = useAuth();
  const { onDuty } = useOnDuty();
  const bottom = useTabBarSpace();
  const { has } = useModules();
  const pk = has('PACKAGES');
  const vis = has('VISITS');
  const [buildingName, setBuildingName] = useState<string | null>(null);
  const [pending, setPending] = useState<Pkg[] | null>(null);
  const [deliveredToday, setDeliveredToday] = useState(0);
  const [visitsInside, setVisitsInside] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [notices, setNotices] = useState<NoticeGroup[]>([]);
  const [marking, setMarking] = useState<string | null>(null);
  const [forgotten, setForgotten] = useState<Forgotten[]>([]);

  const load = useCallback(async () => {
    const b = user?.buildingId;
    if (!b) return;
    const q = (status: string) =>
      !pk ? Promise.resolve(null) : client.graphql({ query: listPackagesByStatus, variables: { buildingId: b, status, limit: 100 } }) as Promise<any>;
    const res = await Promise.allSettled([
      q('RECIBIDO'),
      q('NOTIFICADO'),
      q('ENTREGADO'),
      vis ? client.graphql({ query: listActiveVisits, variables: { buildingId: b } }) : null,
      buildingName ? Promise.resolve(null) : client.graphql({ query: getBuilding, variables: { id: b } }),
      pk ? client.graphql({ query: listPackagesToNotice, variables: { buildingId: b } }) : null,
      pk ? client.graphql({ query: listForgottenPackages, variables: { buildingId: b } }) : null,
    ]);
    const [r, n, e, v, bl, nt, fg] = res.map((x) => (x.status === 'fulfilled' ? (x.value as any)?.data : null));
    const items: Pkg[] = [...(r?.listPackagesByStatus.items ?? []), ...(n?.listPackagesByStatus.items ?? [])];
    setPending(items.sort((a, b2) => +new Date(b2.createdAt) - +new Date(a.createdAt)));
    setDeliveredToday((e?.listPackagesByStatus.items ?? []).filter((p: Pkg) => isToday(p.deliveredAt)).length);
    setVisitsInside(v ? v.listActiveVisits.items.length : null);
    if (bl?.getBuilding?.name) setBuildingName(bl.getBuilding.name);
    // Only the escalated ones (15+ days); 3–14 days is the resident's reminders.
    if (!pk) { setNotices([]); setForgotten([]); }
    if (fg) setForgotten((fg.listForgottenPackages as Forgotten[]).filter((x) => x.stage !== 'RECORDATORIO'));
    if (nt) {
      // One row per unit: the guard calls once for all its packages.
      const groups = new Map<string, NoticeGroup>();
      for (const x of nt.listPackagesToNotice as Notice[]) {
        const p = x.package;
        const g = groups.get(p.unitId) ?? {
          unitId: p.unitId,
          label: [p.towerName, p.unitNumber].filter(Boolean).join(' · '),
          name: p.residentName,
          phone: x.residentPhone,
          ids: [],
          carriers: [],
          days: 0,
          reminder: false,
        };
        g.ids.push(p.id);
        g.carriers.push(p.carrier || 'Paquete');
        g.days = Math.max(g.days, x.daysWaiting);
        g.reminder = g.reminder || x.reminder;
        groups.set(p.unitId, g);
      }
      setNotices([...groups.values()].sort((a, b2) => b2.days - a.days));
    }
  }, [user?.buildingId, buildingName, pk, vis]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const markNoticed = async (g: NoticeGroup, via: string) => {
    if (!user?.buildingId) return;
    setMarking(g.unitId);
    try {
      await client.graphql({ query: markPackageNoticed, variables: { buildingId: user.buildingId, packageIds: g.ids, via } });
      setNotices((list) => list.filter((x) => x.unitId !== g.unitId));
    } catch {
      Alert.alert('Error', 'No se pudo guardar el aviso. Intenta de nuevo.');
    } finally {
      setMarking(null);
    }
  };

  const doReturn = async (f: Forgotten, reason?: string) => {
    if (!user?.buildingId) return;
    setMarking(f.package.id);
    try {
      await client.graphql({ query: markPackageReturned, variables: { buildingId: user.buildingId, packageId: f.package.id, reason } });
      setForgotten((list) => list.filter((x) => x.package.id !== f.package.id));
      setPending((list) => list?.filter((x) => x.id !== f.package.id) ?? list);
    } catch (e: any) {
      Alert.alert('No se pudo marcar', e?.errors?.[0]?.message ?? 'Intenta de nuevo.');
    } finally {
      setMarking(null);
    }
  };

  const confirmReturn = (f: Forgotten) =>
    Alert.alert(
      '¿Devolver al remitente?',
      `${f.package.carrier || 'Paquete'} de ${f.package.recipientName || f.package.residentName}, ${f.daysWaiting} días en caseta. Entrégalo a la paquetería y elige el motivo; le avisaremos al residente.`,
      [
        ...RETURN_REASONS.map((r) => ({ text: r, onPress: () => doReturn(f, r) })),
        { text: 'Cancelar', style: 'cancel' as const },
      ],
    );

  const confirmSignOut = () =>
    Alert.alert('Cerrar sesión', '¿Quieres salir de tu cuenta?', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Salir', style: 'destructive', onPress: async () => { await clearOnDuty(); await signOut(); } },
    ]);

  if (!user?.buildingId) {
    return (
      <View style={[styles.flex, { justifyContent: 'center' }]}>
        <EmptyState
          icon="home"
          title="Sin edificio asignado"
          text="Pide a la administración que asigne tu cuenta a un edificio."
          action="Cerrar sesión"
          onAction={confirmSignOut}
        />
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      <StatusBar style="dark" />
      <KeyboardAwareScrollView
        contentContainerStyle={{ paddingBottom: bottom }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} progressViewOffset={40} />}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <HeroHeader
          eyebrow="Caseta"
          title={buildingName ?? 'Tu edificio'}
          subtitle={new Date().toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })}
          right={
            user.role === 'ADMIN' ? (
              <IconButton icon="grid" label="Volver a administración" tone="glass" onPress={() => router.navigate('/(admin)/(tabs)')} />
            ) : (
              <IconButton icon="log-out" label="Cerrar sesión" tone="glass" onPress={confirmSignOut} />
            )
          }
        >
          {user.role === 'GUARD' && (
            <PressableScale
              style={styles.dutyPill}
              onPress={requestOnDutyPicker}
              accessibilityRole="button"
              accessibilityLabel={onDuty ? `De turno: ${onDuty.name}. Cambiar de guardia` : 'Elegir guardia de turno'}
            >
              <Feather name="shield" size={14} color={colors.primary} />
              <Text style={styles.dutyText} numberOfLines={1}>
                {onDuty ? `De turno: ${shortName(onDuty.name)}` : 'Elegir guardia de turno'}
              </Text>
              <Text style={styles.dutyChange}>Cambiar</Text>
            </PressableScale>
          )}
          <View style={styles.stats}>
            {pk ? <GlassStat icon="package" value={pending ? pending.length : '–'} label="Por entregar" /> : null}
            {vis ? <GlassStat icon="user-check" value={visitsInside ?? '–'} label="Visitas dentro" onPress={() => router.navigate('/(guard)/(tabs)/visits')} /> : null}
            {pk ? <GlassStat icon="check-circle" value={pending ? deliveredToday : '–'} label="Entregados" onPress={() => router.push('/(guard)/history')} /> : null}
          </View>
        </HeroHeader>

        <View style={styles.body}>
          {/* Named after what is happening at the window, most frequent first */}
          <View style={{ gap: 10, marginTop: spacing.md }}>
            {pk ? (
              <>
                <BigAction primary icon="camera" title="Llegó un paquete" sub="Toma foto de la etiqueta" onPress={() => router.navigate('/(guard)/(tabs)/register?camera=1')} />
                <BigAction icon="package" title="Vienen por un paquete" sub="Con código, QR o firma" onPress={() => router.navigate('/(guard)/(tabs)/pickup')} />
              </>
            ) : null}
            {vis ? (
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1 }}><BigAction compact primary={!pk} icon="maximize" title="Escanear QR" sub="Visita que entra o sale" onPress={() => router.navigate('/(guard)/(tabs)/visits?scan=1')} /></View>
                <View style={{ flex: 1 }}><BigAction compact icon="user-plus" title="Visita sin QR" sub="Con identificación" onPress={() => router.navigate('/(guard)/(tabs)/visits?manual=1')} /></View>
              </View>
            ) : null}
          </View>

          {notices.length > 0 && (
            <>
              <SectionHeader title={`Falta avisarles (${notices.length})`} />
              <Text style={styles.noticeHint}>No usan la app. Avísales y toca cómo lo hiciste.</Text>
              <View style={{ gap: spacing.sm }}>
                {notices.map((g) => (
                  <View key={g.unitId} style={styles.noticeCard}>
                    <View style={styles.noticeHead}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.name} numberOfLines={1}>{g.label || 'Departamento'} · {g.name}</Text>
                        <Text style={styles.meta} numberOfLines={1}>
                          {g.ids.length} paquete{g.ids.length === 1 ? '' : 's'} · {g.carriers.join(', ')}
                        </Text>
                      </View>
                      {g.reminder ? (
                        <Badge label={`Recordar · ${g.days} d`} color={colors.warning} bg={colors.warningLight} />
                      ) : (
                        <Badge label="Nuevo" color={colors.primary} bg={colors.primaryLight} />
                      )}
                    </View>
                    <View style={styles.noticeActions}>
                      {marking === g.unitId ? (
                        <ActivityIndicator color={colors.primary} style={{ flex: 1, minHeight: 44 }} />
                      ) : (
                        <>
                          {hasWhatsApp(g.phone) && (
                            <PressableScale
                              style={[styles.noticeBtn, styles.waBtn]}
                              onPress={() =>
                                openWhatsApp(
                                  g.phone,
                                  packageMessage({ residentName: g.name, buildingName, carriers: g.carriers, unitLabel: g.label, daysWaiting: g.days }),
                                  () => markNoticed(g, 'WHATSAPP'),
                                )
                              }
                              accessibilityRole="button"
                              accessibilityLabel={`Avisar por WhatsApp a ${g.name}`}
                            >
                              <Feather name="message-circle" size={15} color={colors.white} />
                              <Text style={[styles.noticeBtnText, { color: colors.white }]}>Avisar por WhatsApp</Text>
                            </PressableScale>
                          )}
                          <PressableScale style={styles.noticeBtn} onPress={() => markNoticed(g, 'INTERFON')} accessibilityRole="button" accessibilityLabel={`Avisé por interfón a ${g.label}`}>
                            <Feather name="phone-call" size={15} color={colors.primaryDark} />
                            <Text style={styles.noticeBtnText}>Avisé por interfón</Text>
                          </PressableScale>
                          <PressableScale style={styles.noticeBtn} onPress={() => markNoticed(g, 'PRESENCIAL')} accessibilityRole="button" accessibilityLabel={`Avisé en persona a ${g.label}`}>
                            <Feather name="user-check" size={15} color={colors.primaryDark} />
                            <Text style={styles.noticeBtnText}>En persona</Text>
                          </PressableScale>
                          {!!g.phone && (
                            <PressableScale
                              style={[styles.noticeBtn, { flex: 0, paddingHorizontal: 14 }]}
                              onPress={() => Linking.openURL(`tel:${g.phone}`)}
                              accessibilityRole="button"
                              accessibilityLabel={`Llamar a ${g.name}`}
                            >
                              <Feather name="phone" size={15} color={colors.primaryDark} />
                            </PressableScale>
                          )}
                        </>
                      )}
                    </View>
                  </View>
                ))}
              </View>
            </>
          )}

          {forgotten.length > 0 && (
            <>
              <SectionHeader title={`Paquetes olvidados (${forgotten.length})`} />
              <Text style={styles.noticeHint}>
                Llevan más de 15 días aquí. A los 30 se regresan a la paquetería.
              </Text>
              <View style={{ gap: spacing.sm }}>
                {forgotten.map((f) => {
                  const p = f.package;
                  const due = f.stage === 'POR_DEVOLVER';
                  const label = [p.towerName, p.unitNumber].filter(Boolean).join(' · ');
                  const name = p.recipientName || p.residentName;
                  return (
                    <View key={p.id} style={[styles.noticeCard, { borderColor: due ? colors.errorLight : colors.warningLight }]}>
                      <View style={styles.noticeHead}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={styles.name} numberOfLines={1}>{label || 'Departamento'} · {name}</Text>
                          <Text style={styles.meta} numberOfLines={1}>
                            {p.carrier || 'Paquete'}{p.trackingNumber ? ` · ${p.trackingNumber}` : ''}
                          </Text>
                          <Text style={styles.meta} numberOfLines={1}>
                            {due ? 'Ya se puede devolver' : `Se devuelve el ${fmtDay(f.returnDate)}`}
                            {f.reminderCount ? ` · ${f.reminderCount} recordatorio${f.reminderCount === 1 ? '' : 's'}` : ''}
                            {!f.residentHasApp ? ' · sin app' : ''}
                          </Text>
                        </View>
                        <Badge
                          label={`${f.daysWaiting} días`}
                          color={due ? colors.error : colors.warning}
                          bg={due ? colors.errorLight : colors.warningLight}
                        />
                      </View>
                      <View style={styles.noticeActions}>
                        {marking === p.id ? (
                          <ActivityIndicator color={colors.primary} style={{ flex: 1, minHeight: 44 }} />
                        ) : (
                          <>
                            {hasWhatsApp(f.residentPhone) && (
                              <PressableScale
                                style={[styles.noticeBtn, { backgroundColor: '#1DA851' }]}
                                onPress={() =>
                                  openWhatsApp(
                                    f.residentPhone,
                                    packageMessage({ residentName: name, buildingName, carriers: [p.carrier || 'Paquete'], unitLabel: label, daysWaiting: f.daysWaiting, returnBy: due ? 'hoy' : fmtDay(f.returnDate) }),
                                  )
                                }
                                accessibilityRole="button"
                                accessibilityLabel={`Recordar por WhatsApp a ${name}`}
                              >
                                <Feather name="message-circle" size={15} color={colors.white} />
                                <Text style={[styles.noticeBtnText, { color: colors.white }]}>WhatsApp</Text>
                              </PressableScale>
                            )}
                            {due && (
                              <PressableScale
                                style={[styles.noticeBtn, { backgroundColor: colors.errorLight }]}
                                onPress={() => confirmReturn(f)}
                                accessibilityRole="button"
                                accessibilityLabel={`Marcar devuelto el paquete de ${name}`}
                              >
                                <Feather name="corner-up-left" size={15} color={colors.error} />
                                <Text style={[styles.noticeBtnText, { color: colors.error }]}>Marcar devuelto</Text>
                              </PressableScale>
                            )}
                            {!due && !hasWhatsApp(f.residentPhone) && (
                              <Text style={[styles.meta, { flex: 1 }]}>Avísale por interfón o en persona.</Text>
                            )}
                          </>
                        )}
                      </View>
                    </View>
                  );
                })}
              </View>
            </>
          )}

        </View>
      </KeyboardAwareScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  body: { paddingHorizontal: spacing.md },
  stats: { flexDirection: 'row', gap: 10, marginTop: spacing.lg },

  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: spacing.md },
  gridCell: { width: '48.5%', flexGrow: 1 },
  action: {
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.gray100,
    minHeight: 120,
    gap: 4,
  },
  actionTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.base, color: colors.text, marginTop: 8 },
  actionSub: { fontSize: fontSize.xs, color: colors.textMuted },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.gray100,
  },
  unitBox: { width: 64, height: 64, borderRadius: 16, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  unitLabel: { fontSize: 9, fontWeight: '800', color: colors.accent, letterSpacing: 1.2 },
  unitNum: { fontFamily: fonts.display, fontSize: 20, color: colors.white },
  name: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  rowBottom: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  ago: { fontSize: fontSize.xs, color: colors.textMuted },
  noticeHint: { fontSize: fontSize.sm + 1, color: colors.textMuted, marginBottom: spacing.sm, lineHeight: 19 },
  noticeCard: { backgroundColor: colors.white, borderRadius: radius.lg, padding: 12, borderWidth: 1.5, borderColor: colors.warningLight, gap: 10 },
  noticeHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  noticeActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  noticeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    borderRadius: radius.md,
    backgroundColor: colors.primaryLight,
  },
  noticeBtnText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primaryDark },
  waBtn: { backgroundColor: '#1DA851', flexBasis: '100%' },
  dutyPill: {
    flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'flex-start', minHeight: 36,
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.full, marginBottom: spacing.md,
    backgroundColor: 'rgba(255,255,255,0.88)',
  },
  dutyText: { color: colors.ink, fontWeight: '600', fontSize: fontSize.sm, flexShrink: 1 },
  dutyChange: { color: colors.primary, fontSize: fontSize.xs, fontWeight: '700', textDecorationLine: 'underline' },
});
