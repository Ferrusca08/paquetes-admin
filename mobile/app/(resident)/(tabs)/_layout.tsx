import { NativeTabs } from 'expo-router/native-tabs';
import { colors } from '../../../lib/theme';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useModules } from '../../../lib/hooks/useModules';
import { AssistantDock } from '../../../components/AssistantButton';

/** Native tab bar (iOS 26 liquid glass: slide a finger across to switch). */
export default function ResidentTabs() {
  const { user } = useAuth();
  const { has } = useModules();
  return (
    <AssistantDock href="/(resident)/assistant" label="Pregunta lo que necesites" enabled={!!user?.residentId && has('ASSISTANT')}>
      <NativeTabs tintColor={colors.primary} minimizeBehavior="onScrollDown">
        <NativeTabs.Trigger name="index">
          <NativeTabs.Trigger.Icon sf={{ default: 'house', selected: 'house.fill' }} md="home" />
          <NativeTabs.Trigger.Label>Inicio</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="packages" hidden={!has('PACKAGES')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'shippingbox', selected: 'shippingbox.fill' }} md="inventory_2" />
          <NativeTabs.Trigger.Label>Paquetes</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="visit-passes" hidden={!has('VISITS')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'qrcode', selected: 'qrcode' }} md="qr_code" />
          <NativeTabs.Trigger.Label>Visitas</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="amenities" hidden={!has('AMENITIES')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'calendar', selected: 'calendar' }} md="event" />
          <NativeTabs.Trigger.Label>Amenidades</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="finance" hidden={!has('FINANCE')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'dollarsign.circle', selected: 'dollarsign.circle.fill' }} md="payments" />
          <NativeTabs.Trigger.Label>Finanzas</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
      </NativeTabs>
    </AssistantDock>
  );
}
