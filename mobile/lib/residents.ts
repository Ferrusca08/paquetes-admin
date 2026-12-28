/** Every resident of the building, page by page (large buildings used to be cut at 500). */
import { generateClient } from 'aws-amplify/api';
import { listResidents } from './graphql/operations';

const client = generateClient();

export async function fetchAllResidents<T>(buildingId: string): Promise<T[]> {
  const out: T[] = [];
  let nextToken: string | null = null;
  do {
    const r = (await client.graphql({ query: listResidents, variables: { buildingId, limit: 500, nextToken } })) as {
      data: { listResidents: { items: T[]; nextToken?: string | null } };
    };
    out.push(...r.data.listResidents.items);
    nextToken = r.data.listResidents.nextToken ?? null;
  } while (nextToken);
  return out;
}

/**
 * Keyboard for the apartment field: numbers, unless the building has
 * apartments with letters ("304B", "PH-2"), which a number pad can't type.
 */
export const unitKeyboard = (numbers: (string | null | undefined)[]) =>
  numbers.some((n) => n && /\D/.test(n)) ? ('default' as const) : ('number-pad' as const);
