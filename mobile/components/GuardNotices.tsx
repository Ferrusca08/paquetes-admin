/**
 * Units that must be told by intercom, WhatsApp or in person because nobody
 * there uses the app, and packages that have waited 15+ days.
 */
import { useState } from 'react';
import { ActivityIndicator, Alert, Linking, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../lib/hooks/useAuth';
import { removeNotice, useNotices, type NoticeGroup } from '../lib/hooks/useNotices';
import { markPackageNoticed } from '../lib/graphql/operations';
import { hasWhatsApp, openWhatsApp, packageMessage } from '../lib/whatsapp';
import { useBuildings } from './admin/kit';
import { Badge, PressableScale, SectionHeader } from './ui';
import { colors, fontSize, radius, spacing } from '../lib/theme';

const client = generateClient();

export function GuardNotices() {
  const { user } = useAuth();
  const { buildings } = useBuildings();
  const buildingName = buildings?.find((b) => b.id === user?.buildingId)?.name ?? null;
  const { notices, longWait } = useNotices();
  const [marking, setMarking] = useState<string | null>(null);

  const markNoticed = async (g: NoticeGroup, via: string) => {
    if (!user?.buildingId) return;
    setMarking(g.unitId);
    try {
      await client.graphql({ query: markPackageNoticed, variables: { buildingId: user.buildingId, packageIds: g.ids, via } });
      removeNotice(g.unitId);
    } catch {
      Alert.alert('Error', 'No se pudo guardar el aviso. Intenta de nuevo.');
    } finally {
      setMarking(null);
    }
  };

  return (
    <View>
      {notices.length > 0 && (
        <>
          <SectionHeader title={`Falta avisarles (${notices.length})`} />
          <Text style={styles.noticeHint}>No usan la app. Avísales y toca cómo lo hiciste.</Text>
          <View style={{ gap: spacing.sm }}>
            {notices.map((g) => (
              <View key={g.unitId} style={styles.noticeCard}>
                <View style={styles.noticeHead}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.name} numberOfLines={2}>{g.label || 'Departamento'} · {g.name}</Text>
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

      {longWait.length > 0 && (
        <>
          <SectionHeader title={`Más de 15 días en caseta (${longWait.length})`} />
          <Text style={styles.noticeHint}>
            Recuérdales que pasen por su paquete.
          </Text>
          <View style={{ gap: spacing.sm }}>
            {longWait.map((f) => {
              const p = f.package;
              const label = [p.towerName, p.unitNumber].filter(Boolean).join(' · ');
              const name = p.recipientName || p.residentName;
              return (
                <View key={p.id} style={[styles.noticeCard, { borderColor: colors.warningLight }]}>
                  <View style={styles.noticeHead}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.name} numberOfLines={2}>{label || 'Departamento'} · {name}</Text>
                      <Text style={styles.meta} numberOfLines={1}>
                        {p.carrier || 'Paquete'}{p.trackingNumber ? ` · ${p.trackingNumber}` : ''}
                      </Text>
                      <Text style={styles.meta} numberOfLines={1}>
                        {[
                          f.reminderCount ? `${f.reminderCount} recordatorio${f.reminderCount === 1 ? '' : 's'}` : 'Sin recordatorios',
                          !f.residentHasApp && 'sin app',
                        ].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                    <Badge
                      label={`${f.daysWaiting} días`}
                      color={colors.warning}
                      bg={colors.warningLight}
                    />
                  </View>
                  <View style={styles.noticeActions}>
                    {hasWhatsApp(f.residentPhone) && (
                      <PressableScale
                        style={[styles.noticeBtn, { backgroundColor: '#1DA851' }]}
                        onPress={() =>
                          openWhatsApp(
                            f.residentPhone,
                            packageMessage({ residentName: name, buildingName, carriers: [p.carrier || 'Paquete'], unitLabel: label, daysWaiting: f.daysWaiting }),
                          )
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`Recordar por WhatsApp a ${name}`}
                      >
                        <Feather name="message-circle" size={15} color={colors.white} />
                        <Text style={[styles.noticeBtnText, { color: colors.white }]}>WhatsApp</Text>
                      </PressableScale>
                    )}
                    {!hasWhatsApp(f.residentPhone) && (
                      <Text style={[styles.meta, { flex: 1 }]}>Avísale por interfón o en persona.</Text>
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  name: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  meta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  noticeHint: { fontSize: fontSize.sm + 1, color: colors.textMuted, marginBottom: spacing.sm, lineHeight: 19 },
  noticeCard: { backgroundColor: colors.white, borderRadius: radius.lg, padding: 12, borderWidth: 1.5, borderColor: colors.warningLight, gap: 10 },
  noticeHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  noticeActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  noticeBtn: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
    paddingHorizontal: 12,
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
});
