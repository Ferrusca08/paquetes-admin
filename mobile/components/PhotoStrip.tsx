/**
 * Photo helpers shared by the incident form (resident) and the incident inbox (admin):
 *  - PhotoPicker: up to `max` photos from camera or library, with remove buttons.
 *  - PhotoThumbs: read-only thumbnails that open a full-screen viewer.
 */
import { useState } from 'react';
import { View, Image, Text, StyleSheet, Modal, Pressable, Alert, ScrollView, useWindowDimensions } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radius, fontSize } from '../lib/theme';
import { haptic } from './ui';

export async function pickPhoto(source: 'camera' | 'library'): Promise<string | null> {
  const perm =
    source === 'camera'
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) {
    Alert.alert(
      'Permiso necesario',
      source === 'camera' ? 'Necesitamos acceso a la cámara para tomar la foto.' : 'Necesitamos acceso a tus fotos para adjuntarlas.',
    );
    return null;
  }
  // quality < 1 re-encodes as a compressed JPEG (keeps uploads small).
  const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, exif: false };
  const res = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
  if (res.canceled || !res.assets[0]) return null;
  haptic('select');
  return res.assets[0].uri;
}

export function PhotoPicker({ photos, onChange, max = 3, disabled }: { photos: string[]; onChange: (p: string[]) => void; max?: number; disabled?: boolean }) {
  const add = () =>
    Alert.alert('Adjuntar foto', undefined, [
      { text: 'Tomar foto', onPress: async () => { const u = await pickPhoto('camera'); if (u) onChange([...photos, u].slice(0, max)); } },
      { text: 'Elegir de la galería', onPress: async () => { const u = await pickPhoto('library'); if (u) onChange([...photos, u].slice(0, max)); } },
      { text: 'Cancelar', style: 'cancel' },
    ]);
  return (
    <View style={styles.row}>
      {photos.map((uri, i) => (
        <View key={uri} style={styles.thumbWrap}>
          <Image source={{ uri }} style={styles.thumb} accessibilityLabel={`Foto ${i + 1}`} />
          {!disabled ? (
            <Pressable
              onPress={() => onChange(photos.filter((p) => p !== uri))}
              style={styles.remove}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={`Quitar foto ${i + 1}`}
            >
              <Feather name="x" size={13} color={colors.white} />
            </Pressable>
          ) : null}
        </View>
      ))}
      {photos.length < max && !disabled ? (
        <Pressable onPress={add} style={({ pressed }) => [styles.add, pressed && { opacity: 0.7 }]} accessibilityRole="button" accessibilityLabel="Adjuntar foto">
          <Feather name="camera" size={20} color={colors.primary} />
          <Text style={styles.addText}>{photos.length ? 'Otra' : 'Foto'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function PhotoThumbs({ urls, size = 64 }: { urls?: string[] | null; size?: number }) {
  const [open, setOpen] = useState<number | null>(null);
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  if (!urls?.length) return null;
  return (
    <>
      <View style={styles.row}>
        {urls.map((u, i) => (
          <Pressable key={u} onPress={() => setOpen(i)} accessibilityRole="imagebutton" accessibilityLabel={`Ver foto ${i + 1} de ${urls.length}`}>
            <Image source={{ uri: u }} style={[styles.thumb, { width: size, height: size }]} />
          </Pressable>
        ))}
      </View>
      <Modal visible={open !== null} transparent animationType="fade" onRequestClose={() => setOpen(null)} statusBarTranslucent>
        <View style={styles.viewer}>
          <ScrollView
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            contentOffset={{ x: (open ?? 0) * width, y: 0 }}
          >
            {urls.map((u) => (
              <Image key={u} source={{ uri: u }} style={{ width, height }} resizeMode="contain" />
            ))}
          </ScrollView>
          <Pressable
            onPress={() => setOpen(null)}
            style={[styles.close, { top: insets.top + 12 }]}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel="Cerrar foto"
          >
            <Feather name="x" size={22} color={colors.white} />
          </Pressable>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  thumbWrap: { position: 'relative' },
  thumb: { width: 72, height: 72, borderRadius: radius.md, backgroundColor: colors.gray100 },
  remove: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: colors.gray700,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: colors.white,
  },
  add: {
    width: 72,
    height: 72,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.primary,
    backgroundColor: colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  addText: { fontSize: fontSize.xs, color: colors.primary, fontWeight: '700' },
  viewer: { flex: 1, backgroundColor: 'rgba(0,0,0,0.94)' },
  close: {
    position: 'absolute',
    right: 16,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255,255,255,0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
