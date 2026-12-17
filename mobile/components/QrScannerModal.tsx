/**
 * Full-screen code scanner.
 *
 * - Default (QR): calls onScan once per opening (the camera fires many times
 *   per second for the same code, so a synchronous ref locks it).
 * - `collectMs` (labels): a label has several barcodes, so after the first one
 *   is seen it keeps listening for a moment and returns every distinct code.
 */
import { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, type BarcodeType } from 'expo-camera';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, fontSize, radius, spacing } from '../lib/theme';

export const LABEL_BARCODES: BarcodeType[] = ['code128', 'code39', 'code93', 'ean13', 'ean8', 'upc_a', 'itf14', 'codabar', 'pdf417', 'datamatrix', 'qr'];

export function QrScannerModal({
  visible,
  title,
  onScan,
  onClose,
  barcodeTypes = ['qr'],
  collectMs,
  onCollect,
  wide = false,
}: {
  visible: boolean;
  title: string;
  onScan?: (data: string) => void;
  onClose: () => void;
  barcodeTypes?: BarcodeType[];
  /** Keep listening this long after the first code and return all of them. */
  collectMs?: number;
  onCollect?: (codes: string[]) => void;
  /** Wide frame for 1D barcodes. */
  wide?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const locked = useRef(false);
  const codes = useRef<Set<string>>(new Set());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (visible) {
      locked.current = false;
      codes.current = new Set();
      setCount(0);
    }
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [visible]);

  const handle = (data: string) => {
    if (locked.current || !data) return;
    if (!collectMs) {
      locked.current = true;
      onScan?.(data);
      return;
    }
    if (!codes.current.has(data)) {
      codes.current.add(data);
      setCount(codes.current.size);
    }
    if (!timer.current) {
      timer.current = setTimeout(() => {
        locked.current = true;
        timer.current = null;
        onCollect?.([...codes.current]);
      }, collectMs);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.container}>
        {visible ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes }}
            onBarcodeScanned={({ data }) => handle(data)}
          />
        ) : null}
        <View style={styles.overlay} pointerEvents="none">
          <View style={[styles.frame, wide && styles.frameWide, count > 0 && styles.frameHit]} />
          <Text style={styles.text}>{count > 0 ? `Leyendo… ${count} código${count === 1 ? '' : 's'}` : title}</Text>
        </View>
        <Pressable
          style={[styles.close, { bottom: insets.bottom + 32 }]}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Cancelar escaneo"
        >
          <Text style={styles.closeText}>Cancelar</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.black },
  overlay: { ...StyleSheet.absoluteFill, justifyContent: 'center', alignItems: 'center', gap: spacing.lg },
  frame: { width: 240, height: 240, borderRadius: 24, borderWidth: 3, borderColor: 'rgba(255,255,255,0.9)' },
  frameWide: { width: 300, height: 150, borderRadius: 18 },
  frameHit: { borderColor: '#34D399' },
  text: {
    color: colors.white,
    fontSize: fontSize.md,
    fontWeight: '600',
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderRadius: radius.md,
    textAlign: 'center',
    marginHorizontal: spacing.lg,
  },
  close: {
    position: 'absolute',
    alignSelf: 'center',
    backgroundColor: colors.white,
    paddingHorizontal: spacing.xl,
    minHeight: 48,
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  closeText: { color: colors.gray900, fontSize: fontSize.base, fontWeight: '700' },
});
