import { Stack } from 'expo-router';
import { colors } from '../../lib/theme';

/** Administration app: native tabs in (tabs). */
export default function AdminLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
      <Stack.Screen name="(tabs)" />
    </Stack>
  );
}
