/** Administración — Asistente del edificio seleccionado (see components/AssistantChat). */
import { useAuth } from '../../lib/hooks/useAuth';
import AssistantChat from '../../components/AssistantChat';

export default function AdminAssistant() {
  const { user } = useAuth();
  const buildingId = user?.buildingId ?? null;
  const owner = user?.sub && buildingId ? `admin.${user.sub}.${buildingId}` : null;
  // key: switching buildings starts from that building's own conversation.
  return <AssistantChat key={owner ?? 'none'} mode="admin" ownerKey={owner} buildingId={buildingId} />;
}
