import { NativeTabs } from 'expo-router/native-tabs';
import { useAuth } from '../../../lib/hooks/useAuth';
import { colors } from '../../../lib/theme';

/**
 * Native tab bar: on iOS 26 it is the system "liquid glass" bar (slide a
 * finger across it to switch tabs; it shrinks while scrolling); on Android
 * it is the Material bottom navigation.
 */
export default function GuardTabs() {
  const { user } = useAuth();
  return (
    <NativeTabs tintColor={colors.primary} minimizeBehavior="onScrollDown">
      <NativeTabs.Trigger name="index">
        <NativeTabs.Trigger.Icon sf={{ default: 'house', selected: 'house.fill' }} md="home" />
        <NativeTabs.Trigger.Label>Inicio</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="register">
        <NativeTabs.Trigger.Icon sf={{ default: 'shippingbox', selected: 'shippingbox.fill' }} md="add_box" />
        <NativeTabs.Trigger.Label>Registrar</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="pickup">
        <NativeTabs.Trigger.Icon sf={{ default: 'checkmark.square', selected: 'checkmark.square.fill' }} md="check_box" />
        <NativeTabs.Trigger.Label>Entregar</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="visits">
        <NativeTabs.Trigger.Icon sf={{ default: 'person.badge.plus', selected: 'person.badge.plus.fill' }} md="person_add" />
        <NativeTabs.Trigger.Label>Visitas</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      {/* Max 5 tabs: Finanzas only for admins. */}
      <NativeTabs.Trigger name="finance" hidden={user?.role !== 'ADMIN'}>
        <NativeTabs.Trigger.Icon sf={{ default: 'dollarsign.circle', selected: 'dollarsign.circle.fill' }} md="payments" />
        <NativeTabs.Trigger.Label>Finanzas</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
