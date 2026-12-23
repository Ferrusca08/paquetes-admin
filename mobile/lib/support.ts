/** Support reports from a building's administration to UrbantIA (see app/(admin)/support.tsx). */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { adminClient } from '../components/admin/kit';
import { colors } from './theme';

export type Reply = { name?: string | null; staff: boolean; text: string; at: string };
export type Ticket = { id: string; subject: string; body: string; category: string; status: string; createdByName?: string | null; replies: Reply[]; createdAt: string; updatedAt: string };

const TICKET = `id subject body category status createdByName replies { name staff text at } createdAt updatedAt`;
export const SUPPORT_LIST = `query ListSupportTickets($b: ID!) { listSupportTickets(buildingId: $b) { ${TICKET} } }`;
export const SUPPORT_CREATE = `mutation CreateSupportTicket($i: CreateSupportTicketInput!) { createSupportTicket(input: $i) { ${TICKET} } }`;
export const SUPPORT_REPLY = `mutation ReplySupportTicket($i: ReplySupportTicketInput!) { replySupportTicket(input: $i) { ${TICKET} } }`;

export const SUPPORT_CATEGORIES: { value: string; label: string }[] = [
  { value: 'FAILURE', label: 'Algo no funciona' },
  { value: 'QUESTION', label: 'Tengo una duda' },
  { value: 'PLAN_CHANGE', label: 'Cambiar funciones' },
  { value: 'OTHER', label: 'Otro' },
];
export const CAT_LABEL = Object.fromEntries(SUPPORT_CATEGORIES.map((c) => [c.value, c.label]));
export const SUPPORT_STATUS: Record<string, { label: string; color: string; bg: string }> = {
  OPEN: { label: 'Abierto', color: colors.warning, bg: colors.warningLight },
  IN_REVIEW: { label: 'En revisión', color: colors.primaryDark, bg: colors.primaryLight },
  RESOLVED: { label: 'Resuelto', color: '#0B6B36', bg: colors.successLight },
};

export const seenKey = (b: string) => `supportSeen.${b}`;

/** Reports whose latest reply is from UrbantIA and arrived after the admin last looked. */
export async function supportUnread(buildingId: string): Promise<number> {
  const r = (await adminClient.graphql({ query: SUPPORT_LIST, variables: { b: buildingId } })) as { data: { listSupportTickets: Ticket[] } };
  const seen = (await AsyncStorage.getItem(seenKey(buildingId))) ?? '';
  return r.data.listSupportTickets.filter((t) => {
    const last = t.replies[t.replies.length - 1];
    return last?.staff && last.at > seen;
  }).length;
}

