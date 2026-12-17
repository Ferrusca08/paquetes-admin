/**
 * Resident — "Ficha de retiro": share a pending package so someone else
 * (family, a neighbor, the cleaning lady) can pick it up, like a visit pass.
 *
 * The slip is a link (retiro.html#<token>) with a QR the guard scans. The
 * guard never sees the pickup code; the resident can change who picks up or
 * stop sharing at any time (the old link stops working).
 */
import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import QRCode from 'react-native-qrcode-svg';
import { generateClient } from 'aws-amplify/api';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { sharePackagePickup, revokePackagePickupShare } from '../lib/graphql/operations';
import { Badge, Button, Field, haptic, KeyboardAwareScrollView, Title, useSheetKeyboard } from './ui';
import { colors, fontSize, radius, spacing } from '../lib/theme';

const client = generateClient();

const BADGE_BASE_URL =
  process.env.EXPO_PUBLIC_BADGE_BASE_URL ?? 'https://ferrusca08.github.io/paquetes-admin/badge.html';
const SLIP_BASE_URL =
  process.env.EXPO_PUBLIC_SLIP_BASE_URL ?? BADGE_BASE_URL.replace(/badge\.html$/, 'retiro.html');
export const slipUrl = (token: string) => `${SLIP_BASE_URL}#${token}`;

export type ShareablePkg = {
  id: string;
  buildingId: string;
  carrier?: string | null;
  towerName?: string | null;
  unitNumber?: string | null;
  shareToken?: string | null;
  sharedPickerName?: string | null;
};

const errMsg = (e: any, fallback: string) =>
  e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ¿])/, '') || fallback;

export function PickupShareSheet({
  pkg,
  onClose,
  onChanged,
}: {
  pkg: ShareablePkg | null;
  onClose: () => void;
  /** Called with the new token/name (null token = no longer shared). */
  onChanged?: (id: string, shareToken: string | null, pickerName: string | null) => void;
}) {
  const insets = useSafeAreaInsets();
  const sheetKb = useSheetKeyboard();
  const [token, setToken] = useState<string | null>(null);
  const [picker, setPicker] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!pkg) return;
    setToken(pkg.shareToken ?? null);
    setPicker(pkg.sharedPickerName ?? '');
    setEditing(!pkg.shareToken);
  }, [pkg]);

  if (!pkg) return null;
  const unit = [pkg.towerName, pkg.unitNumber ? `Depto ${pkg.unitNumber}` : ''].filter(Boolean).join(' · ');
  const what = pkg.carrier ? `paquete de ${pkg.carrier}` : 'paquete';
  const savedName = pkg.sharedPickerName ?? '';

  const create = async () => {
    setBusy(true);
    try {
      const r = (await client.graphql({
        query: sharePackagePickup,
        variables: { buildingId: pkg.buildingId, packageId: pkg.id, pickerName: picker.trim() || null },
      })) as { data: { sharePackagePickup: { shareToken: string; pickerName: string | null } } };
      const s = r.data.sharePackagePickup;
      haptic('success');
      setToken(s.shareToken);
      setPicker(s.pickerName ?? '');
      setEditing(false);
      onChanged?.(pkg.id, s.shareToken, s.pickerName);
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo crear la ficha', errMsg(e, 'Intenta de nuevo.'));
    } finally {
      setBusy(false);
    }
  };

  const share = async () => {
    if (!token) return;
    const who = picker.trim();
    await Share.share({
      message:
        `${who ? `Hola ${who.split(' ')[0]}, ` : ''}te comparto la ficha para recoger mi ${what}` +
        `${unit ? ` (${unit})` : ''}. En la caseta muestra este código QR al guardia:\n${slipUrl(token)}`,
    });
  };

  const revoke = () => {
    Alert.alert('Dejar de compartir', 'El enlace y el código QR que enviaste dejarán de funcionar.', [
      { text: 'Volver', style: 'cancel' },
      {
        text: 'Dejar de compartir',
        style: 'destructive',
        onPress: async () => {
          setBusy(true);
          try {
            await client.graphql({ query: revokePackagePickupShare, variables: { buildingId: pkg.buildingId, packageId: pkg.id } });
            haptic('success');
            onChanged?.(pkg.id, null, null);
            onClose();
          } catch (e) {
            Alert.alert('No se pudo cancelar', errMsg(e, 'Intenta de nuevo.'));
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Cerrar" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }, sheetKb.sheetStyle]}>
          <View style={styles.grabber} />
          <View style={styles.head}>
            <Title size="lg">Ficha de retiro</Title>
            <Pressable onPress={onClose} hitSlop={10} style={styles.close} accessibilityRole="button" accessibilityLabel="Cerrar">
              <Feather name="x" size={22} color={colors.gray600} />
            </Pressable>
          </View>

          <KeyboardAwareScrollView keyboardPadding={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: spacing.md, paddingBottom: spacing.sm }}>
            {editing ? (
              <>
                <Text style={styles.lead}>
                  ¿No puedes bajar? Comparte esta ficha con quien vaya a recoger tu {what}. En la caseta solo muestra el QR.
                </Text>
                <Field
                  label="¿Quién lo va a recoger? (opcional)"
                  helper="El guardia verá este nombre al escanear el QR."
                  icon="user"
                  value={picker}
                  onChangeText={setPicker}
                  placeholder="Ej. María López"
                  autoCapitalize="words"
                  maxLength={80}
                  returnKeyType="done"
                  onSubmitEditing={create}
                />
                <Button title={token ? 'Guardar' : 'Crear ficha con QR'} icon={token ? 'check' : 'maximize'} onPress={create} loading={busy} />
                {token ? (
                  <Button title="Cancelar" variant="ghost" size="md" onPress={() => { setPicker(savedName); setEditing(false); }} />
                ) : null}
              </>
            ) : token ? (
              <>
                <View style={{ alignItems: 'center', gap: 6 }}>
                  <Text style={styles.kicker}>{picker ? 'RECOGE' : 'PAQUETE DE'}</Text>
                  <Title size="xl" style={{ textAlign: 'center' }}>{picker || unit || 'Tu departamento'}</Title>
                  <Badge label={[pkg.carrier, picker ? unit : ''].filter(Boolean).join(' · ') || 'Paquete'} color={colors.primaryDark} bg={colors.primaryLight} icon="package" />
                </View>
                <View style={styles.qrBox} accessibilityLabel="Código QR de la ficha de retiro">
                  <QRCode value={slipUrl(token)} size={200} color={colors.ink} backgroundColor={colors.white} />
                </View>
                <Text style={styles.hint}>El guardia escanea este código en la caseta. Te avisaremos cuando lo recojan.</Text>
                <Button title={picker ? `Compartir con ${picker.split(' ')[0]}` : 'Compartir ficha'} icon="share-2" onPress={share} />
                <View style={styles.row}>
                  <Button title="Cambiar quién recoge" variant="ghost" size="md" icon="edit-2" onPress={() => setEditing(true)} style={{ flex: 1 }} />
                  <Button title="Dejar de compartir" variant="danger" size="md" onPress={revoke} loading={busy} style={{ flex: 1 }} />
                </View>
              </>
            ) : null}
          </KeyboardAwareScrollView>
        </View>
      </View>
    </Modal>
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
    maxHeight: '92%',
  },
  grabber: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: colors.gray300, marginBottom: 8 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.sm },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  lead: { fontSize: fontSize.sm, color: colors.textMuted, lineHeight: 20 },
  kicker: { fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 1.4, color: colors.accentText },
  qrBox: { alignSelf: 'center', padding: 14, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray200 },
  hint: { fontSize: fontSize.xs, color: colors.textMuted, textAlign: 'center' },
  row: { flexDirection: 'row', gap: spacing.sm },
});
