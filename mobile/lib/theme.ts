/**
 * UrbantIA design tokens.
 *
 * Brand: deep navy (#0B2545) + cyan (#4FB8CC) from the logo, with a vivid
 * blue for actions. Legacy names (primary, gray50…gray900, etc.) are kept so
 * every screen picks up the new palette; new code should prefer the semantic
 * tokens (ink, surface, text, border…) and the components in components/ui.
 */
import { Platform } from 'react-native';

export const colors = {
  // Brand
  ink: '#0B2545', // navy — hero surfaces, headings on light
  inkSoft: '#13315C',
  accent: '#4FB8CC', // cyan — decorative only (fails text contrast on white)
  accentText: '#0E7C8A', // cyan that passes 4.5:1 on white

  // Actions
  primary: '#155EEF',
  primaryDark: '#0B4BD1',
  primaryLight: '#E8EFFE',

  // Feedback
  success: '#12A150',
  successLight: '#E3F6EB',
  warning: '#C26A05',
  warningLight: '#FFF3DF',
  error: '#E5484D',
  errorLight: '#FDECEC',

  // Neutrals (slate, tuned so 500+ pass 4.5:1 on white)
  gray50: '#F4F6FA',
  gray100: '#EDF0F5',
  gray200: '#E2E7EF',
  gray300: '#CBD3DF',
  gray400: '#8A94A6',
  gray500: '#5D6A7E',
  gray600: '#475569',
  gray700: '#334155',
  gray800: '#1E293B',
  gray900: '#0F172A',
  white: '#FFFFFF',
  black: '#000000',

  // Semantic aliases
  background: '#F4F6FA',
  surface: '#FFFFFF',
  text: '#0F172A',
  textMuted: '#5D6A7E',
  border: '#E2E7EF',
  overlay: 'rgba(11,37,69,0.55)',
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 20,
  xl: 28,
  full: 9999,
} as const;

export const fontSize = {
  xs: 12,
  sm: 13,
  base: 15,
  md: 17,
  lg: 20,
  xl: 24,
  xxl: 32,
  hero: 44,
} as const;

/** Display face for titles and big numbers; body text stays on the system font. */
export const fonts = {
  display: 'PlusJakartaSans_800ExtraBold',
  displayBold: 'PlusJakartaSans_700Bold',
  displaySemi: 'PlusJakartaSans_600SemiBold',
} as const;

export const shadow = {
  card: Platform.select({
    ios: { shadowColor: '#0B2545', shadowOpacity: 0.06, shadowRadius: 12, shadowOffset: { width: 0, height: 4 } },
    default: { elevation: 2, shadowColor: '#0B2545' },
  })!,
  raised: Platform.select({
    ios: { shadowColor: '#0B2545', shadowOpacity: 0.12, shadowRadius: 20, shadowOffset: { width: 0, height: 8 } },
    default: { elevation: 8, shadowColor: '#0B2545' },
  })!,
};

/** Motion tokens (ms). Exits are faster than entrances. */
export const motion = {
  press: 120,
  enter: 260,
  exit: 180,
  stagger: 45,
} as const;

// Map PackageStatus enum to display color + label + icon
export const statusConfig = {
  RECIBIDO: { color: colors.primary, bg: colors.primaryLight, label: 'Recibido', icon: 'inbox' },
  NOTIFICADO: { color: colors.warning, bg: colors.warningLight, label: 'Notificado', icon: 'bell' },
  ENTREGADO: { color: colors.success, bg: colors.successLight, label: 'Entregado', icon: 'check-circle' },
  DEVUELTO: { color: colors.gray600, bg: colors.gray100, label: 'Devuelto', icon: 'corner-up-left' },
  EXPIRADO: { color: colors.error, bg: colors.errorLight, label: 'Expirado', icon: 'alert-circle' },
} as const;
