import { Redirect } from 'expo-router';
import { View, ActivityIndicator } from 'react-native';
import { useAuth } from '../lib/hooks/useAuth';
import { colors } from '../lib/theme';

export default function Index() {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.white }}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!user) return <Redirect href="/(auth)/login" />;

  if (user.role === 'RESIDENT') return <Redirect href="/(resident)/(tabs)" />;
  if (user.role === 'ADMIN') return <Redirect href="/(admin)/(tabs)" />;

  return <Redirect href="/(guard)/(tabs)" />;
}
