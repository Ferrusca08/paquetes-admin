/**
 * Administración — Reportar un problema a UrbantIA: new report, the
 * building's reports with UrbantIA's replies, and a reply box per report.
 */
import { useCallback, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, Alert, RefreshControl } from 'react-native';
import { useFocusEffect } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CAT_LABEL, SUPPORT_CATEGORIES, SUPPORT_CREATE, SUPPORT_LIST, SUPPORT_REPLY, SUPPORT_STATUS, Ticket, seenKey } from '../../lib/support';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../lib/hooks/useAuth';
import { colors, spacing, fontSize, radius } from '../../lib/theme';
import { Badge, Button, Card, Chip, EmptyState, SectionHeader, SkeletonList, haptic } from '../../components/ui';
import { adminClient, errMsg, shortDate } from '../../components/admin/kit';

export default function AdminSupport() {
  const { user } = useAuth();
  const buildingId = user?.buildingId ?? null;
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<Ticket[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [category, setCategory] = useState('FAILURE');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [replyFor, setReplyFor] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [replying, setReplying] = useState(false);

  const load = useCallback(async () => {
    if (!buildingId) return;
    try {
      const r = (await adminClient.graphql({ query: SUPPORT_LIST, variables: { b: buildingId } })) as { data: { listSupportTickets: Ticket[] } };
      setItems([...r.data.listSupportTickets].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      await AsyncStorage.setItem(seenKey(buildingId), new Date().toISOString());
    } catch (e) {
      setItems((prev) => prev ?? []);
      Alert.alert('No se pudieron cargar tus reportes', errMsg(e));
    }
  }, [buildingId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const send = async () => {
    if (!buildingId) return;
    if (subject.trim().length < 4) return Alert.alert('Falta el título', 'Escribe en pocas palabras qué pasa.');
    if (body.trim().length < 10) return Alert.alert('Falta detalle', 'Cuéntanos qué pasó, en qué pantalla y desde cuándo.');
    setSending(true);
    try {
      const r = (await adminClient.graphql({
        query: SUPPORT_CREATE,
        variables: { i: { buildingId, category, subject: subject.trim(), body: body.trim() } },
      })) as { data: { createSupportTicket: Ticket } };
      haptic('success');
      setItems((list) => [r.data.createSupportTicket, ...(list ?? [])]);
      setSubject('');
      setBody('');
      Alert.alert('Reporte enviado', 'UrbantIA lo revisará y te responderá aquí mismo.');
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo enviar', errMsg(e));
    } finally {
      setSending(false);
    }
  };

  const sendReply = async (t: Ticket) => {
    if (!buildingId || !reply.trim()) return;
    setReplying(true);
    try {
      const r = (await adminClient.graphql({ query: SUPPORT_REPLY, variables: { i: { buildingId, id: t.id, text: reply.trim() } } })) as {
        data: { replySupportTicket: Ticket };
      };
      haptic('success');
      setItems((list) => list?.map((x) => (x.id === t.id ? r.data.replySupportTicket : x)) ?? list);
      setReply('');
      setReplyFor(null);
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo enviar', errMsg(e));
    } finally {
      setReplying(false);
    }
  };

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={{ padding: spacing.md, paddingBottom: insets.bottom + spacing.xl, gap: spacing.sm }}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} tintColor={colors.primary} />}
    >
      <Card>
        <Text style={styles.lead}>Cuéntanos qué pasó. Te respondemos aquí y en el panel web.</Text>
        <Text style={styles.label}>¿De qué se trata?</Text>
        <View style={styles.chips}>
          {SUPPORT_CATEGORIES.map((c) => (
            <Chip key={c.value} label={c.label} selected={category === c.value} onPress={() => setCategory(c.value)} />
          ))}
        </View>
        <Text style={styles.label}>Título</Text>
        <TextInput
          value={subject}
          onChangeText={setSubject}
          placeholder="Ej. No llegan avisos de paquete"
          placeholderTextColor={colors.gray400}
          style={styles.input}
          maxLength={120}
          accessibilityLabel="Título del reporte"
        />
        <Text style={styles.label}>Qué pasó</Text>
        <TextInput
          value={body}
          onChangeText={setBody}
          placeholder="Qué intentabas hacer, qué viste y desde cuándo."
          placeholderTextColor={colors.gray400}
          style={[styles.input, { minHeight: 110, textAlignVertical: 'top' }]}
          multiline
          maxLength={2000}
          accessibilityLabel="Descripción del problema"
        />
        <Button title="Enviar reporte" icon="send" onPress={send} loading={sending} style={{ marginTop: spacing.md }} />
      </Card>

      <SectionHeader title="Tus reportes" />
      {items === null ? (
        <SkeletonList rows={2} />
      ) : items.length === 0 ? (
        <EmptyState icon="message-square" title="Sin reportes" text="Cuando nos escribas, aquí verás el estado y nuestras respuestas." />
      ) : (
        items.map((t) => {
          const st = SUPPORT_STATUS[t.status] ?? SUPPORT_STATUS.OPEN;
          return (
            <Card key={t.id}>
              <View style={styles.head}>
                <Text style={styles.title} numberOfLines={2}>{t.subject}</Text>
                <Badge label={st.label} color={st.color} bg={st.bg} />
              </View>
              <Text style={styles.meta}>
                {CAT_LABEL[t.category] ?? 'Otro'} · {t.createdByName || 'Administración'} · {shortDate(t.createdAt)}
              </Text>
              <Text style={styles.body}>{t.body}</Text>
              {t.replies.map((r, i) => (
                <View key={i} style={[styles.reply, r.staff && styles.replyStaff]}>
                  <Text style={styles.replyName}>{r.staff ? 'UrbantIA' : r.name || 'Administración'} · {shortDate(r.at)}</Text>
                  <Text style={styles.replyText}>{r.text}</Text>
                </View>
              ))}
              {replyFor === t.id ? (
                <>
                  <TextInput
                    value={reply}
                    onChangeText={setReply}
                    placeholder="Escribe tu comentario"
                    placeholderTextColor={colors.gray400}
                    style={[styles.input, { marginTop: spacing.sm, minHeight: 80, textAlignVertical: 'top' }]}
                    multiline
                    maxLength={2000}
                    autoFocus
                    accessibilityLabel={`Comentario para ${t.subject}`}
                  />
                  <View style={styles.row}>
                    <Button title="Cancelar" variant="ghost" size="md" onPress={() => { setReplyFor(null); setReply(''); }} style={{ flex: 1 }} />
                    <Button title="Enviar" icon="send" size="md" onPress={() => sendReply(t)} loading={replying} disabled={!reply.trim()} style={{ flex: 1 }} />
                  </View>
                </>
              ) : (
                <Button
                  title={t.status === 'RESOLVED' ? 'Sigue pasando' : 'Agregar comentario'}
                  variant="ghost"
                  icon="message-circle"
                  size="md"
                  onPress={() => { setReplyFor(t.id); setReply(''); }}
                  style={{ marginTop: spacing.sm, alignSelf: 'flex-start', paddingHorizontal: spacing.md }}
                />
              )}
            </Card>
          );
        })
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  lead: { fontSize: fontSize.sm, color: colors.textMuted, lineHeight: 19 },
  label: { fontSize: fontSize.sm, fontWeight: '700', color: colors.gray700, marginTop: spacing.md, marginBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  input: { borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: colors.text, backgroundColor: colors.white, minHeight: 48 },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: spacing.sm },
  title: { fontSize: fontSize.base, fontWeight: '800', color: colors.text, flex: 1 },
  meta: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 4 },
  body: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 8, lineHeight: 19 },
  reply: { marginTop: spacing.sm, padding: 12, borderRadius: radius.md, backgroundColor: colors.gray100 },
  replyStaff: { backgroundColor: colors.primaryLight },
  replyName: { fontSize: fontSize.xs, fontWeight: '700', color: colors.gray700 },
  replyText: { fontSize: fontSize.sm, color: colors.text, marginTop: 4, lineHeight: 19 },
  row: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
});
