/**
 * Chat with the building assistant (Bedrock), for residents and administrators.
 *
 * It answers from the building's rules/FAQ and live data, and can *propose*
 * actions (residents: reserve, visit pass, report; administrators: publish an
 * announcement, close an incident, update maintenance). A proposal shows as a
 * card; nothing happens until the person taps Confirmar.
 */
import { type ComponentRef, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { generateClient } from 'aws-amplify/api';
import {
  askAdminAssistant,
  askAssistant,
  getAdminAssistantConversation,
  getAssistantConversation,
  resolveAdminAssistantAction,
  resolveAssistantAction,
} from '../lib/graphql/operations';
import { colors, fonts, fontSize, radius, spacing, shadow } from '../lib/theme';
import { AssistantMark } from './AssistantButton';
import { Button, FadeIn, haptic, IconBubble, useKeyboardHeight } from './ui';

type Action = { id: string; type: string; summary: string; status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'FAILED' };
type Msg = { role: 'user' | 'assistant'; text: string; createdAt: string; action?: Action | null };
type Reply = { conversationId: string; remainingToday?: number | null; messages: Msg[] };

const client = generateClient();
const storeKey = (owner: string) => `assistant.conversation.${owner}`;
const errMsg = (e: any, fallback: string) =>
  e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ¿])/, '') || fallback;

type Mode = 'resident' | 'admin';

const COPY: Record<Mode, { intro: string; placeholder: string; suggestions: string[] }> = {
  resident: {
    intro:
      'Pregunta por el reglamento, tus paquetes, tu saldo o las amenidades. También puedo preparar reservas, pases de visita y reportes; tú los confirmas.',
    placeholder: 'Escribe tu pregunta',
    suggestions: ['¿Tengo paquetes?', '¿Cuánto debo y cómo pago?', '¿Cuál es el horario de silencio?', 'Quiero reservar una amenidad'],
  },
  admin: {
    intro:
      'Pregunta por cobranza, adeudos, paquetes, incidencias, mantenimientos o reservas. También redacto avisos y actualizo incidencias; tú confirmas.',
    placeholder: 'Pregunta sobre el edificio',
    suggestions: ['¿Cómo va la cobranza del mes?', '¿Quiénes deben 2 meses o más?', '¿Qué incidencias siguen abiertas?', 'Redacta un aviso de corte de agua'],
  },
};

const OPS = {
  resident: { ask: [askAssistant, 'askAssistant'], resolve: [resolveAssistantAction, 'resolveAssistantAction'], get: [getAssistantConversation, 'getAssistantConversation'] },
  admin: { ask: [askAdminAssistant, 'askAdminAssistant'], resolve: [resolveAdminAssistantAction, 'resolveAdminAssistantAction'], get: [getAdminAssistantConversation, 'getAdminAssistantConversation'] },
} as const;

const ACTION_ICON: Record<string, keyof typeof Feather.glyphMap> = {
  RESERVA: 'calendar',
  CANCELAR_RESERVA: 'calendar',
  PASE_VISITA: 'user-plus',
  REPORTE: 'alert-triangle',
  AVISO: 'volume-2',
  ESTADO_INCIDENCIA: 'check-square',
  ESTADO_MANTENIMIENTO: 'tool',
};
const STATUS_LABEL: Record<Action['status'], { label: string; color: string; icon: keyof typeof Feather.glyphMap }> = {
  PENDING: { label: 'Pendiente', color: colors.warning, icon: 'clock' },
  CONFIRMED: { label: 'Hecho', color: colors.success, icon: 'check-circle' },
  CANCELLED: { label: 'Cancelado', color: colors.gray500, icon: 'x-circle' },
  FAILED: { label: 'No se pudo', color: colors.error, icon: 'alert-circle' },
};

/** Minimal markdown: **bold** and "- " bullets — what the model actually emits. */
function RichText({ text, color }: { text: string; color: string }) {
  const lines = text.split('\n');
  return (
    <View style={{ gap: 4 }}>
      {lines.map((line, i) => {
        if (!line.trim()) return null;
        const heading = /^#{1,4}\s+/.test(line);
        const bullet = /^\s*[-•*]\s+/.test(line);
        const body = line.replace(/^\s*[-•*]\s+/, '').replace(/^#{1,4}\s+/, heading ? '**' : '') + (heading ? '**' : '');
        const parts = body.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
        const content = parts.map((p, j) =>
          p.startsWith('**') && p.endsWith('**') ? (
            <Text key={j} style={{ fontWeight: '700' }}>
              {p.slice(2, -2)}
            </Text>
          ) : (
            <Text key={j}>{p}</Text>
          ),
        );
        return bullet ? (
          <View key={i} style={styles.bulletRow}>
            <Text style={[styles.msgText, { color }]}>•</Text>
            <Text style={[styles.msgText, { color, flex: 1 }]}>{content}</Text>
          </View>
        ) : (
          <Text key={i} style={[styles.msgText, { color }]}>
            {content}
          </Text>
        );
      })}
    </View>
  );
}

function ActionCard({
  action,
  busy,
  onResolve,
}: {
  action: Action;
  busy: boolean;
  onResolve: (confirm: boolean) => void;
}) {
  const s = STATUS_LABEL[action.status] ?? STATUS_LABEL.PENDING;
  return (
    <View style={styles.actionCard}>
      <View style={styles.actionHead}>
        <IconBubble icon={ACTION_ICON[action.type] ?? 'zap'} size={36} />
        <Text style={styles.actionSummary}>{action.summary}</Text>
      </View>
      {action.status === 'PENDING' ? (
        <View style={styles.actionButtons}>
          <Button title="Cancelar" variant="ghost" size="md" style={{ flex: 1 }} disabled={busy} onPress={() => onResolve(false)} />
          <Button title="Confirmar" size="md" icon="check" style={{ flex: 1 }} loading={busy} onPress={() => onResolve(true)} />
        </View>
      ) : (
        <View style={styles.statusRow}>
          <Feather name={s.icon} size={14} color={s.color} />
          <Text style={[styles.statusText, { color: s.color }]}>{s.label}</Text>
        </View>
      )}
    </View>
  );
}

function Typing() {
  return (
    <View style={styles.typing} accessible accessibilityLabel="El asistente está escribiendo">
      <AssistantMark size={34} thinking />
      <Text style={styles.typingText}>Buscando…</Text>
    </View>
  );
}

/**
 * ownerKey: who the stored conversation belongs to (residentId, or admin sub +
 * building). buildingId: required in admin mode.
 */
export default function AssistantChat({ mode, ownerKey, buildingId }: { mode: Mode; ownerKey: string | null; buildingId?: string | null }) {
  const residentId = ownerKey; // storage owner
  const copy = COPY[mode];
  const ops = OPS[mode];
  const scope = mode === 'admin' ? { buildingId } : {};
  const insets = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // Coming from the bar on Inicio: ready to type, once the screen has slid in.
  const { focus } = useLocalSearchParams<{ focus?: string }>();
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    if (focus !== '1') return;
    const t = setTimeout(() => field.current?.focus(), 450);
    return () => clearTimeout(t);
  }, [focus]);

  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [resolving, setResolving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);

  const apply = useCallback(
    (r: Reply) => {
      setConversationId(r.conversationId);
      setMessages(r.messages);
      if (r.remainingToday != null) setRemaining(r.remainingToday);
      if (residentId) AsyncStorage.setItem(storeKey(residentId), r.conversationId).catch(() => {});
    },
    [residentId],
  );

  // Pick up the last conversation (kept 30 days on the server).
  useEffect(() => {
    if (!residentId) {
      setRestoring(false);
      return;
    }
    (async () => {
      try {
        const id = await AsyncStorage.getItem(storeKey(residentId));
        if (!id) return;
        const res: any = await client.graphql({ query: ops.get[0], variables: { ...scope, conversationId: id } });
        const r = res.data?.[ops.get[1]] as Reply | null;
        if (r) apply(r);
        else await AsyncStorage.removeItem(storeKey(residentId));
      } catch {
        // Expired or unreachable: start fresh.
      } finally {
        setRestoring(false);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [residentId, apply, buildingId]);

  useEffect(() => {
    const t = setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(t);
  }, [messages.length, sending, kb]);

  const send = async (text: string) => {
    const message = text.replace(/\s+/g, ' ').trim();
    if (!message || sending) return;
    haptic('light');
    setError(null);
    setInput('');
    setSending(true);
    // Optimistic: show the question right away.
    setMessages((m) => [...m, { role: 'user', text: message, createdAt: new Date().toISOString() }]);
    try {
      const res: any = await client.graphql({
        query: ops.ask[0],
        variables: { ...scope, conversationId, message },
      });
      const r = res.data[ops.ask[1]] as Reply;
      apply(r);
      if (r.messages.at(-1)?.action?.status === 'PENDING') haptic('select');
    } catch (e) {
      setMessages((m) => m.slice(0, -1));
      setInput(message);
      setError(errMsg(e, 'No pude responder. Revisa tu conexión e inténtalo de nuevo.'));
      haptic('error');
    } finally {
      setSending(false);
    }
  };

  const resolve = async (actionId: string, confirm: boolean) => {
    if (!conversationId) return;
    setResolving(actionId);
    setError(null);
    try {
      const res: any = await client.graphql({
        query: ops.resolve[0],
        variables: { ...scope, conversationId, actionId, confirm },
      });
      const r = res.data[ops.resolve[1]] as Reply;
      apply(r);
      const done = r.messages.find((m) => m.action?.id === actionId)?.action?.status;
      haptic(done === 'CONFIRMED' ? 'success' : done === 'FAILED' ? 'error' : 'light');
    } catch (e) {
      setError(errMsg(e, 'No se pudo completar. Inténtalo de nuevo.'));
      haptic('error');
    } finally {
      setResolving(null);
    }
  };

  const reset = async () => {
    haptic('light');
    setConversationId(null);
    setMessages([]);
    setError(null);
    if (residentId) await AsyncStorage.removeItem(storeKey(residentId)).catch(() => {});
  };

  const bottomPad = kb > 0 ? kb + (Platform.OS === 'ios' ? 0 : spacing.sm) : Math.max(insets.bottom, spacing.sm);
  const empty = !restoring && messages.length === 0;
  const canSend = input.trim().length > 0 && !sending && remaining !== 0;

  return (
    <View style={styles.flex}>
      <Stack.Screen
        options={{
          headerRight: () =>
            messages.length > 0 ? (
              <Pressable onPress={reset} hitSlop={8} style={styles.headerBtn} accessibilityRole="button" accessibilityLabel="Nueva conversación">
                <Feather name="edit" size={20} color={colors.primary} />
              </Pressable>
            ) : null,
        }}
      />

      <ScrollView
        ref={scroll}
        style={styles.flex}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {restoring ? (
          <ActivityIndicator style={{ marginTop: spacing.xl }} color={colors.gray400} />
        ) : empty ? (
          <FadeIn style={styles.intro}>
            <AssistantMark size={76} />
            <Text style={styles.introTitle}>¿En qué te ayudo?</Text>
            <Text style={styles.introText}>{copy.intro}</Text>
            <View style={styles.suggestions}>
              {copy.suggestions.map((s) => (
                <Pressable
                  key={s}
                  onPress={() => send(s)}
                  style={({ pressed }) => [styles.suggestion, pressed && { backgroundColor: colors.primaryLight }]}
                  accessibilityRole="button"
                >
                  <Text style={styles.suggestionText}>{s}</Text>
                </Pressable>
              ))}
            </View>
          </FadeIn>
        ) : (
          messages.map((m, i) => {
            const mine = m.role === 'user';
            return (
              <View key={`${m.createdAt}-${i}`} style={{ alignItems: mine ? 'flex-end' : 'flex-start', gap: spacing.sm }}>
                {!mine && messages[i - 1]?.role !== 'assistant' ? <AssistantMark size={34} /> : null}
                {m.text ? (
                  <View style={[styles.bubble, mine ? styles.myBubble : styles.botBubble]}>
                    <RichText text={m.text} color={mine ? colors.white : colors.text} />
                  </View>
                ) : null}
                {m.action ? (
                  <ActionCard action={m.action} busy={resolving === m.action.id} onResolve={(c) => resolve(m.action!.id, c)} />
                ) : null}
              </View>
            );
          })
        )}
        {sending ? <Typing /> : null}
      </ScrollView>

      <View style={[styles.composerWrap, { paddingBottom: bottomPad }]}>
        {error ? (
          <Text style={styles.error} accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        <View style={styles.composer}>
          <TextInput
            ref={field}
            value={input}
            onChangeText={setInput}
            placeholder={remaining === 0 ? 'Llegaste al límite de hoy' : copy.placeholder}
            placeholderTextColor={colors.gray400}
            style={styles.input}
            multiline
            maxLength={500}
            editable={remaining !== 0}
            accessibilityLabel="Pregunta para el asistente"
            onSubmitEditing={() => send(input)}
            blurOnSubmit={false}
          />
          <Pressable
            onPress={() => send(input)}
            disabled={!canSend}
            style={[styles.sendBtn, !canSend && styles.sendBtnOff]}
            accessibilityRole="button"
            accessibilityLabel="Enviar"
            hitSlop={6}
            accessibilityState={{ disabled: !canSend }}
          >
            <Feather name="arrow-up" size={20} color={colors.white} />
          </Pressable>
        </View>
        <Text style={styles.disclaimer}>
          Respuestas generadas con IA a partir de la información del {mode === 'admin' ? 'edificio' : 'condominio'}
          {remaining != null ? ` · ${remaining} preguntas restantes hoy` : ''}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  headerBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: 4 },
  list: { padding: spacing.md, gap: spacing.md, flexGrow: 1 },

  intro: { alignItems: 'center', paddingTop: spacing.xl, paddingHorizontal: spacing.md, gap: spacing.sm },
  introTitle: { fontFamily: fonts.display, fontSize: fontSize.xl, color: colors.text, marginTop: spacing.sm },
  introText: { fontSize: fontSize.base, color: colors.textMuted, textAlign: 'center', lineHeight: 22, maxWidth: 340 },
  suggestions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: spacing.sm, marginTop: spacing.md },
  suggestion: {
    paddingHorizontal: 14,
    minHeight: 40,
    justifyContent: 'center',
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  suggestionText: { fontSize: fontSize.sm, color: colors.primaryDark, fontWeight: '600' },

  bubble: { maxWidth: '86%', paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.lg },
  myBubble: { backgroundColor: colors.primary, borderBottomRightRadius: 6 },
  botBubble: { backgroundColor: colors.surface, borderBottomLeftRadius: 6, ...shadow.card },
  msgText: { fontSize: fontSize.base, lineHeight: 22 },
  bulletRow: { flexDirection: 'row', gap: 6 },
  typing: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, alignSelf: 'flex-start' },
  typingText: { fontSize: fontSize.sm, color: colors.textMuted },

  actionCard: {
    width: '86%',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.primaryLight,
    padding: spacing.md,
    gap: spacing.md,
    ...shadow.card,
  },
  actionHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  actionSummary: { flex: 1, fontSize: fontSize.base, fontWeight: '600', color: colors.text, lineHeight: 21 },
  actionButtons: { flexDirection: 'row', gap: spacing.sm },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusText: { fontSize: fontSize.sm, fontWeight: '600' },

  composerWrap: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    backgroundColor: colors.background,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: 6,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: colors.border,
    paddingLeft: spacing.md,
    paddingRight: 5,
    paddingVertical: 5,
  },
  input: { flex: 1, fontSize: fontSize.base, color: colors.text, maxHeight: 120, paddingTop: 9, paddingBottom: 9 },
  sendBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
  sendBtnOff: { backgroundColor: colors.gray300 },
  error: { fontSize: fontSize.sm, color: colors.error, textAlign: 'center' },
  disclaimer: { fontSize: fontSize.xs, color: colors.gray500, textAlign: 'center' },
});
