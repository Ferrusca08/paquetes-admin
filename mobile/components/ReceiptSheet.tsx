/**
 * Bottom sheet where a resident uploads the photo of a transfer/deposit
 * receipt. Flow: presigned PUT to S3 → createPaymentReceipt (identity comes
 * from the token server-side). The administration reviews it in the panel.
 */
import { useEffect, useMemo, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { generateClient } from 'aws-amplify/api';
import { createPaymentReceipt, getReceiptUploadUrl } from '../lib/graphql/operations';
import { colors, fontSize, radius, spacing } from '../lib/theme';
import { uploadToS3 } from '../lib/upload';
import { Button, Field, haptic, Segmented, Title, useKeyboardHeight, KeyboardAwareScrollView } from './ui';

const client = generateClient();
const DAY_NAMES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

function ymd(d: Date) {
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
}

function friendly(e: unknown): string {
  const msg =
    (e as { errors?: { message?: string }[] })?.errors?.[0]?.message ?? (e as { message?: string })?.message ?? '';
  if (/Network|network|fetch/.test(msg)) return 'Sin conexión. Revisa tu internet e intenta de nuevo.';
  // Server validation messages are already in Spanish.
  if (/[áéíóúñ]|comprobante|monto|foto|fecha/i.test(msg)) return msg;
  return 'No pudimos enviar el comprobante. Intenta de nuevo.';
}

export function ReceiptSheet({
  visible,
  onClose,
  onSent,
  suggestedAmount,
}: {
  visible: boolean;
  onClose: () => void;
  onSent: () => void;
  suggestedAmount?: number;
}) {
  const insets = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  const [photo, setPhoto] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [dayOffset, setDayOffset] = useState(0);
  const [method, setMethod] = useState<'SPEI' | 'DEPOSIT'>('SPEI');
  const [notes, setNotes] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [amountError, setAmountError] = useState('');

  useEffect(() => {
    if (!visible) return;
    setPhoto(null);
    setAmount(suggestedAmount && suggestedAmount > 0 ? String(suggestedAmount) : '');
    setDayOffset(0);
    setMethod('SPEI');
    setNotes('');
    setError('');
    setAmountError('');
  }, [visible, suggestedAmount]);

  const days = useMemo(
    () =>
      Array.from({ length: 7 }, (_, i) => {
        const d = new Date(Date.now() - i * 86400000);
        return {
          offset: i,
          label: i === 0 ? 'Hoy' : i === 1 ? 'Ayer' : DAY_NAMES[d.getDay()],
          sub: `${d.getDate()}/${d.getMonth() + 1}`,
          value: ymd(d),
        };
      }),
    [visible],
  );

  const pick = async (source: 'camera' | 'library') => {
    setError('');
    const perm =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      setError(
        source === 'camera'
          ? 'Necesitamos acceso a la cámara para tomar la foto.'
          : 'Necesitamos acceso a tus fotos para elegir el comprobante.',
      );
      return;
    }
    // quality < 1 makes the picker re-encode as a compressed JPEG.
    const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, exif: false };
    const res = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
    if (res.canceled || !res.assets[0]) return;
    haptic('select');
    setPhoto(res.assets[0].uri);
  };

  const submit = async () => {
    setError('');
    const value = Number(amount.replace(/[$,\s]/g, ''));
    if (!photo) {
      setError('Agrega la foto del comprobante.');
      return;
    }
    if (!(value > 0)) {
      setAmountError('Escribe el monto que pagaste.');
      return;
    }
    setSending(true);
    try {
      const up = (await client.graphql({ query: getReceiptUploadUrl, variables: { fileExtension: 'jpg' } })) as {
        data: { getReceiptUploadUrl: { uploadUrl: string; uploadKey: string } };
      };
      const { uploadUrl, uploadKey } = up.data.getReceiptUploadUrl;
      try {
        await uploadToS3(uploadUrl, photo);
      } catch {
        throw new Error('No pudimos subir la foto. Intenta de nuevo.');
      }
      await client.graphql({
        query: createPaymentReceipt,
        variables: {
          input: {
            uploadKey,
            amount: Math.round(value * 100) / 100,
            paidDate: days[dayOffset].value,
            method,
            notes: notes.trim() || null,
          },
        },
      });
      haptic('success');
      onSent();
    } catch (e) {
      haptic('error');
      setError(friendly(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Cerrar" />
        <View style={[styles.sheet, { paddingBottom: (kb || insets.bottom) + spacing.md }]}>
          <View style={styles.grabber} />
          <View style={styles.head}>
            <Title size="lg">Subir comprobante</Title>
            <Pressable onPress={onClose} hitSlop={10} style={styles.close} accessibilityRole="button" accessibilityLabel="Cerrar">
              <Feather name="x" size={22} color={colors.gray600} />
            </Pressable>
          </View>
          <KeyboardAwareScrollView keyboardPadding={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: spacing.md, paddingBottom: spacing.sm }}>
            <Text style={styles.intro}>
              Sube la foto o captura de tu transferencia o depósito. La administración lo revisará y lo aplicará a tu saldo.
            </Text>

            {photo ? (
              <View>
                <Image source={{ uri: photo }} style={styles.preview} resizeMode="cover" accessibilityLabel="Foto del comprobante" />
                <Pressable onPress={() => setPhoto(null)} style={styles.replace} accessibilityRole="button" hitSlop={6}>
                  <Feather name="refresh-cw" size={14} color={colors.primary} />
                  <Text style={styles.replaceText}>Cambiar foto</Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.pickRow}>
                <PickButton icon="camera" label="Tomar foto" onPress={() => pick('camera')} />
                <PickButton icon="image" label="Elegir de galería" onPress={() => pick('library')} />
              </View>
            )}

            <Field
              label="Monto pagado"
              icon="dollar-sign"
              value={amount}
              onChangeText={(t) => {
                setAmount(t.replace(/[^0-9.,]/g, ''));
                if (amountError) setAmountError('');
              }}
              placeholder="0.00"
              keyboardType="decimal-pad"
              maxLength={12}
              error={amountError}
            />

            <View>
              <Text style={styles.label}>¿Cuándo pagaste?</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.dayRow}>
                {days.map((d) => {
                  const on = d.offset === dayOffset;
                  return (
                    <Pressable
                      key={d.offset}
                      style={[styles.day, on && styles.dayOn]}
                      onPress={() => {
                        haptic('select');
                        setDayOffset(d.offset);
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: on }}
                      accessibilityLabel={`${d.label} ${d.sub}`}
                    >
                      <Text style={[styles.dayLabel, on && styles.dayTextOn]}>{d.label}</Text>
                      <Text style={[styles.daySub, on && styles.dayTextOn]}>{d.sub}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            <View>
              <Text style={styles.label}>Forma de pago</Text>
              <Segmented
                value={method}
                onChange={setMethod}
                options={[
                  { value: 'SPEI', label: 'Transferencia' },
                  { value: 'DEPOSIT', label: 'Depósito' },
                ]}
              />
            </View>

            <Field
              label="Nota (opcional)"
              icon="message-circle"
              value={notes}
              onChangeText={setNotes}
              placeholder="Ej. Pago de diciembre"
              maxLength={200}
            />

            {error ? (
              <View style={styles.error} accessibilityLiveRegion="assertive">
                <Feather name="alert-circle" size={16} color={colors.error} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            ) : null}
          </KeyboardAwareScrollView>
          <Button title="Enviar comprobante" icon="send" onPress={submit} loading={sending} style={{ marginTop: spacing.sm }} />
        </View>
      </View>
    </Modal>
  );
}

function PickButton({ icon, label, onPress }: { icon: keyof typeof Feather.glyphMap; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.pick, pressed && { opacity: 0.7 }]} accessibilityRole="button">
      <View style={styles.pickIcon}>
        <Feather name={icon} size={22} color={colors.primary} />
      </View>
      <Text style={styles.pickText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.overlay },
  sheet: {
    backgroundColor: colors.white,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingHorizontal: spacing.md,
    paddingTop: 8,
    maxHeight: '94%',
  },
  grabber: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: colors.gray300, marginBottom: 8 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.xs },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  intro: { fontSize: fontSize.sm, color: colors.textMuted, lineHeight: 19 },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginBottom: 8 },

  pickRow: { flexDirection: 'row', gap: spacing.sm },
  pick: {
    flex: 1,
    minHeight: 104,
    borderRadius: radius.lg,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.primary + '55',
    backgroundColor: '#F5F8FF',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  pickIcon: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
  pickText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primaryDark },
  preview: { width: '100%', height: 220, borderRadius: radius.lg, backgroundColor: colors.gray100 },
  replace: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginTop: 8, minHeight: 32 },
  replaceText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primary },

  dayRow: { gap: 8, paddingRight: spacing.sm },
  day: {
    minWidth: 60,
    minHeight: 56,
    paddingHorizontal: 10,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.white,
  },
  dayOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  dayLabel: { fontSize: fontSize.sm, fontWeight: '700', color: colors.text, textTransform: 'capitalize' },
  daySub: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  dayTextOn: { color: colors.white },

  error: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', borderRadius: radius.md, padding: 12, backgroundColor: colors.errorLight },
  errorText: { flex: 1, fontSize: fontSize.sm, fontWeight: '600', color: '#B42318', lineHeight: 19 },
});
