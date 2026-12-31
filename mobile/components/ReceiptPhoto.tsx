/** Photo of a payment receipt: take it, pick it from the gallery, or change it. */
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { colors, fontSize, radius, spacing } from '../lib/theme';
import { haptic } from './ui';

export function ReceiptPhoto({ photo, onChange, onError }: { photo: string | null; onChange: (uri: string | null) => void; onError: (msg: string) => void }) {
  const pick = async (source: 'camera' | 'library') => {
    onError('');
    const perm = source === 'camera' ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      onError(source === 'camera' ? 'Necesitamos acceso a la cámara para tomar la foto.' : 'Necesitamos acceso a tus fotos para elegir el comprobante.');
      return;
    }
    // quality < 1 makes the picker re-encode as a compressed JPEG.
    const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, exif: false };
    const res = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
    if (res.canceled || !res.assets[0]) return;
    haptic('select');
    onChange(res.assets[0].uri);
  };

  if (photo) {
    return (
      <View>
        <Image source={{ uri: photo }} style={styles.preview} resizeMode="cover" accessibilityLabel="Foto del comprobante" />
        <Pressable onPress={() => onChange(null)} style={styles.replace} accessibilityRole="button" hitSlop={6}>
          <Feather name="refresh-cw" size={14} color={colors.primary} />
          <Text style={styles.replaceText}>Cambiar foto</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View style={styles.row}>
      <Pick icon="camera" label="Tomar foto" onPress={() => pick('camera')} />
      <Pick icon="image" label="Elegir de galería" onPress={() => pick('library')} />
    </View>
  );
}

function Pick({ icon, label, onPress }: { icon: 'camera' | 'image'; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.pick, pressed && { opacity: 0.7 }]} accessibilityRole="button">
      <View style={styles.icon}><Feather name={icon} size={22} color={colors.primary} /></View>
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: spacing.sm },
  pick: {
    flex: 1, minHeight: 104, borderRadius: radius.lg, borderWidth: 1.5, borderStyle: 'dashed', borderColor: colors.primary + '55',
    backgroundColor: '#F5F8FF', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  icon: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
  text: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primaryDark },
  preview: { width: '100%', height: 220, borderRadius: radius.lg, backgroundColor: colors.gray100 },
  replace: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginTop: 8, minHeight: 44 },
  replaceText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primary },
});
