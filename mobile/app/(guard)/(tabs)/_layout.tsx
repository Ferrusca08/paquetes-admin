import { NativeTabs } from 'expo-router/native-tabs';
import { colors } from '../../../lib/theme';
import { useModules } from '../../../lib/hooks/useModules';

/**
 * Native tab bar: on iOS 26 it is the system "liquid glass" bar (slide a
 * finger across it to switch tabs; it shrinks while scrolling); on Android
 * it is the Material bottom navigation.
 */
export default function GuardTabs() {
  const { has } = useModules();
  return (
    <NativeTabs tintColor={colors.primary} minimizeBehavior="onScrollDown">
      <NativeTabs.Trigger name="index">
        <NativeTabs.Trigger.Icon sf={{ default: 'house', selected: 'house.fill' }} md="home" />
        <NativeTabs.Trigger.Label>Inicio</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="register" hidden={!has('PACKAGES')}>
        <NativeTabs.Trigger.Icon sf={{ default: 'shippingbox', selected: 'shippingbox.fill' }} md="add_box" />
        <NativeTabs.Trigger.Label>Registrar</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="pickup" hidden={!has('PACKAGES')}>
        <NativeTabs.Trigger.Icon sf={{ default: 'checkmark.square', selected: 'checkmark.square.fill' }} md="check_box" />
        <NativeTabs.Trigger.Label>Entregar</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="visits" hidden={!has('VISITS')}>
        <NativeTabs.Trigger.Icon sf={{ default: 'person.badge.plus', selected: 'person.badge.plus.fill' }} md="person_add" />
        <NativeTabs.Trigger.Label>Visitas</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
