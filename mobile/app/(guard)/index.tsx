/**
 * Entry to the caseta: straight to the first task the building contracted
 * (packages, or visits when it has no packages).
 */
import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useAuth } from '../../lib/hooks/useAuth';
import { useModules } from '../../lib/hooks/useModules';
import { confirmGuardSignOut } from '../../components/DutyDock';
import { EmptyState } from '../../components/ui';
import { colors } from '../../lib/theme';

/** Without signal the plan never arrives: open Registrar, which works offline. */
const PLAN_WAIT_MS = 2500;

export default function GuardEntry() {
  const { user, signOut } = useAuth();
  const { known, has } = useModules();
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), PLAN_WAIT_MS);
    return () => clearTimeout(t);
  }, []);

  if (user && !user.buildingId) {
    return (
      <View style={styles.center}>
        <EmptyState
          icon="home"
          title="Sin edificio asignado"
          text="Pide a la administración que asigne tu cuenta a un edificio."
          action="Cerrar sesión"
          onAction={() => confirmGuardSignOut(signOut)}
        />
      </View>
    );
  }
  if (!known && !waited) {
    return <View style={styles.center}><ActivityIndicator size="large" color={colors.primary} /></View>;
  }
  return <Redirect href={has('PACKAGES') ? '/(guard)/(tabs)/register' : '/(guard)/(tabs)/visits'} />;
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', backgroundColor: colors.background },
});
