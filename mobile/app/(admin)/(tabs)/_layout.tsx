import { NativeTabs } from 'expo-router/native-tabs';
import { colors } from '../../../lib/theme';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useModules } from '../../../lib/hooks/useModules';
import { AssistantDock } from '../../../components/AssistantButton';

/** Administration tabs (max 5). The caseta screens are reachable from Más → Modo caseta. */
export default function AdminTabs() {
  const { user } = useAuth();
  const { has } = useModules();
  return (
    <AssistantDock href="/(admin)/assistant" label="Pregunta sobre tu edificio" enabled={!!user?.buildingId && has('ADMIN_ASSISTANT')}>
      <NativeTabs tintColor={colors.primary} minimizeBehavior="onScrollDown">
        <NativeTabs.Trigger name="index">
          <NativeTabs.Trigger.Icon sf={{ default: 'square.grid.2x2', selected: 'square.grid.2x2.fill' }} md="dashboard" />
          <NativeTabs.Trigger.Label>Inicio</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="reports" hidden={!has('COMMUNITY')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'exclamationmark.bubble', selected: 'exclamationmark.bubble.fill' }} md="report" />
          <NativeTabs.Trigger.Label>Reportes</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="finance" hidden={!has('FINANCE')}>
          <NativeTabs.Trigger.Icon sf={{ default: 'dollarsign.circle', selected: 'dollarsign.circle.fill' }} md="payments" />
          <NativeTabs.Trigger.Label>Finanzas</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="residents">
          <NativeTabs.Trigger.Icon sf={{ default: 'person.2', selected: 'person.2.fill' }} md="group" />
          <NativeTabs.Trigger.Label>Residentes</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="more">
          <NativeTabs.Trigger.Icon sf={{ default: 'ellipsis.circle', selected: 'ellipsis.circle.fill' }} md="more_horiz" />
          <NativeTabs.Trigger.Label>Más</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
      </NativeTabs>
    </AssistantDock>
  );
}
