/** Liquid glass surface (iOS 26+); a frosted white one everywhere else. */
import { ReactNode } from 'react';
import { Platform, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import { GlassView } from 'expo-glass-effect';
import { LIQUID_GLASS } from './ui';
import { shadow } from '../lib/theme';

export function Glass({ radius, style, children }: { radius: number; style?: StyleProp<ViewStyle>; children?: ReactNode }) {
  return (
    <View style={[!LIQUID_GLASS && [styles.frosted, shadow.raised], { borderRadius: radius }, style]}>
      {LIQUID_GLASS ? <GlassView glassEffectStyle="regular" isInteractive style={[StyleSheet.absoluteFill, { borderRadius: radius }]} /> : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  frosted: {
    // Android draws the shadow through see-through surfaces, so it stays almost solid there.
    backgroundColor: Platform.OS === 'android' ? 'rgba(255,255,255,0.97)' : 'rgba(255,255,255,0.78)',
    borderWidth: 1,
    borderColor: 'rgba(11,37,69,0.12)', // keeps its edge over white cards
    ...(Platform.OS === 'web' ? ({ backdropFilter: 'blur(18px) saturate(170%)', boxShadow: '0 6px 20px rgba(11,37,69,0.14)' } as object) : null),
  },
});
