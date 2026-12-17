/**
 * Voice dictation for package registration.
 *
 * The guard says something like "Paquete de Amazon para Juan Pérez, torre B
 * departamento 302" and the backend (Claude on Bedrock) turns it into the same
 * shape the label OCR returns, so the register screen can reuse its resident
 * matching.
 *
 * Speech-to-text runs on the device with expo-speech-recognition. That module is
 * native and is NOT included in Expo Go, so it is loaded only when present; in
 * Expo Go the card falls back to a text field where the guard can use the
 * keyboard's own microphone button.
 */
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, StyleSheet, ActivityIndicator, Alert } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { Feather } from '@expo/vector-icons';
import { PressableScale, Button, haptic } from './ui';
import { colors, spacing, fontSize, radius } from '../lib/theme';

type SpeechModule = {
  requestPermissionsAsync(): Promise<{ granted: boolean }>;
  isRecognitionAvailable(): boolean;
  start(options: Record<string, unknown>): void;
  stop(): void;
  abort(): void;
  addListener(event: string, cb: (e: any) => void): { remove(): void };
};

// Only touch the library when the native side exists (APK / dev build).
const Speech: SpeechModule | null = (() => {
  if (!requireOptionalNativeModule('ExpoSpeechRecognition')) return null;
  try {
    return require('expo-speech-recognition').ExpoSpeechRecognitionModule as SpeechModule;
  } catch {
    return null;
  }
})();

export const nativeDictationAvailable = !!Speech;

export function DictationCard({
  onSubmit,
  busy,
}: {
  /** Receives the final transcript; resolves when the form has been filled. */
  onSubmit: (text: string) => Promise<void>;
  busy: boolean;
}) {
  const [text, setText] = useState('');
  const [listening, setListening] = useState(false);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const finalRef = useRef('');
  // Listeners are registered once; read the latest onSubmit through a ref.
  const submitRef = useRef(onSubmit);
  submitRef.current = onSubmit;

  useEffect(() => {
    if (!Speech) return;
    const subs = [
      Speech.addListener('result', (e) => {
        const t: string = e.results?.[0]?.transcript ?? '';
        setText(t);
        if (e.isFinal) finalRef.current = t;
      }),
      Speech.addListener('end', () => {
        setListening(false);
        const t = finalRef.current.trim();
        finalRef.current = '';
        if (t.length >= 3) submitRef.current(t);
      }),
      Speech.addListener('error', (e) => {
        setListening(false);
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        Alert.alert('Dictado', e.message || 'No se pudo reconocer la voz. Intenta de nuevo.');
      }),
    ];
    return () => {
      subs.forEach((s) => s.remove());
      Speech.abort();
    };
  }, []);

  const startListening = async () => {
    if (!Speech) {
      // Expo Go: hand over to the keyboard's dictation.
      inputRef.current?.focus();
      return;
    }
    if (listening) {
      Speech.stop();
      return;
    }
    const perm = await Speech.requestPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permiso requerido', 'Activa el micrófono para dictar los datos del paquete.');
      return;
    }
    if (!Speech.isRecognitionAvailable()) {
      Alert.alert('Dictado no disponible', 'Este teléfono no tiene un servicio de reconocimiento de voz activo.');
      return;
    }
    haptic('medium');
    setText('');
    finalRef.current = '';
    setListening(true);
    Speech.start({ lang: 'es-MX', interimResults: true, continuous: false, addsPunctuation: true });
  };

  const submitTyped = () => {
    const t = text.trim();
    if (t.length < 3) return;
    submitRef.current(t);
  };

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <PressableScale
          onPress={startListening}
          disabled={busy}
          hapticKind={null}
          accessibilityRole="button"
          accessibilityLabel={listening ? 'Detener dictado' : 'Dictar datos del paquete'}
          style={[styles.mic, listening && styles.micActive]}
        >
          <Feather name={listening ? 'square' : 'mic'} size={22} color={colors.white} />
        </PressableScale>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>{listening ? 'Escuchando…' : 'Dictar por voz'}</Text>
          <Text style={styles.hint}>
            {Speech
              ? 'Ej. “Amazon para Juan Pérez, torre B depto 302, guía 1Z99…”'
              : 'Toca el campo y usa el micrófono del teclado.'}
          </Text>
        </View>
        {busy && <ActivityIndicator color={colors.primary} />}
      </View>

      <TextInput
        ref={inputRef}
        style={styles.input}
        value={text}
        onChangeText={setText}
        placeholder="Lo dictado aparece aquí…"
        placeholderTextColor={colors.gray400}
        multiline
        maxLength={600}
        editable={!listening && !busy}
      />
      {!listening && text.trim().length >= 3 && (
        <Button
          title="Llenar campos con el dictado"
          icon="zap"
          variant="secondary"
          onPress={submitTyped}
          loading={busy}
          style={{ marginTop: spacing.sm }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  mic: {
    width: 48,
    height: 48,
    borderRadius: radius.full,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micActive: { backgroundColor: colors.error },
  title: { fontSize: fontSize.base, fontWeight: '700', color: colors.gray900 },
  hint: { fontSize: fontSize.xs, color: colors.gray500, marginTop: 2 },
  input: {
    marginTop: spacing.sm,
    minHeight: 64,
    backgroundColor: colors.gray50,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    fontSize: fontSize.base,
    color: colors.gray900,
    textAlignVertical: 'top',
  },
});
