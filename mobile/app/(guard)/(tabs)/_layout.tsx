import { useEffect } from 'react';
import { usePathname } from 'expo-router';
import { NativeTabs } from 'expo-router/native-tabs';
import { colors } from '../../../lib/theme';
import { DutyDock } from '../../../components/DutyDock';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useModules } from '../../../lib/hooks/useModules';
import { refreshNotices, useNotices } from '../../../lib/hooks/useNotices';

/**
 * Native tab bar: on iOS 26 it is the system "liquid glass" bar (slide a
 * finger across it to switch tabs; it shrinks while scrolling); on Android
 * it is the Material bottom navigation.
 */
export default function GuardTabs() {
  const { user } = useAuth();
  const { has } = useModules();
  const packages = has('PACKAGES');
  const { notices, longWait } = useNotices();
  const toTell = notices.length + longWait.length;
  // Changing task is a good moment to check who still has to be told.
  const path = usePathname();
  useEffect(() => {
    if (user?.buildingId && packages) refreshNotices(user.buildingId);
  }, [user?.buildingId, packages, path]);
  return (
    <DutyDock>
    <NativeTabs tintColor={colors.primary} minimizeBehavior="onScrollDown">
      <NativeTabs.Trigger name="register" hidden={!packages}>
        <NativeTabs.Trigger.Icon sf={{ default: 'shippingbox', selected: 'shippingbox.fill' }} md="add_box" />
        <NativeTabs.Trigger.Label>Registrar</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="pickup" hidden={!packages}>
        <NativeTabs.Trigger.Icon sf={{ default: 'checkmark.square', selected: 'checkmark.square.fill' }} md="check_box" />
        <NativeTabs.Trigger.Label>Entregar</NativeTabs.Trigger.Label>
        {toTell ? <NativeTabs.Trigger.Badge>{String(toTell)}</NativeTabs.Trigger.Badge> : null}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="visits" hidden={!has('VISITS')}>
        <NativeTabs.Trigger.Icon sf={{ default: 'person.badge.plus', selected: 'person.badge.plus.fill' }} md="person_add" />
        <NativeTabs.Trigger.Label>Visitas</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
    </DutyDock>
  );
}
