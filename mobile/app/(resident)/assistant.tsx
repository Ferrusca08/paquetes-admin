/** Resident — Asistente (see components/AssistantChat). */
import { useAuth } from '../../lib/hooks/useAuth';
import AssistantChat from '../../components/AssistantChat';

export default function ResidentAssistant() {
  const { user } = useAuth();
  return <AssistantChat mode="resident" ownerKey={user?.residentId ?? null} />;
}
