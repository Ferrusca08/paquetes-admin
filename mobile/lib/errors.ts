/**
 * Sends app failures to UrbantIA's console (reportClientError), so problems
 * show up per building without the user having to describe them.
 *
 * Only real faults are sent: crashes and server errors. Validation messages
 * ("falta el depto") are expected and stay out. Capped per app session.
 */
import { Platform } from 'react-native';
import { generateClient } from 'aws-amplify/api';
import { fetchAuthSession } from 'aws-amplify/auth';
import Constants from 'expo-constants';

const client = generateClient();
const MAX_PER_SESSION = 10;
let sent = 0;
let currentBuilding: string | null = null;
let currentScreen = 'app';

/** Called by the root layout so reports carry the building and screen. */
export function setErrorContext(buildingId: string | null, screen?: string) {
  currentBuilding = buildingId;
  if (screen) currentScreen = screen;
}

const FAULT = /^Lambda:|Timeout|Internal|Unhandled|ServiceUnavailable/;

/** True for server/infra failures, false for user-facing validation errors. */
export function isFault(e: unknown): boolean {
  const errs = (e as { errors?: { errorType?: string }[] })?.errors;
  if (Array.isArray(errs)) return errs.some((x) => FAULT.test(x?.errorType ?? ''));
  return false;
}

const mutation = /* GraphQL */ `mutation ReportClientError($i: ClientErrorInput!) { reportClientError(input: $i) }`;

export async function reportClientError(where: string, message: string, detail?: string, code?: string) {
  if (sent >= MAX_PER_SESSION) return;
  sent++;
  try {
    // Signed-out users can't report (the API needs a session); skip quietly.
    const s = await fetchAuthSession();
    if (!s.tokens?.idToken) return;
    await client.graphql({
      query: mutation,
      variables: {
        i: {
          source: 'app',
          where: (where || currentScreen).slice(0, 120),
          message: String(message || 'Error').slice(0, 500),
          detail: detail ? detail.slice(0, 2000) : null,
          code: code ?? null,
          appVersion: Constants.expoConfig?.version ?? null,
          platform: Platform.OS,
          buildingId: currentBuilding,
        },
      },
    });
  } catch {
    // Never let error reporting cause another error.
  }
}

/** Report a caught API error only if it is a real fault. */
export function reportIfFault(where: string, e: unknown) {
  if (!isFault(e)) return;
  const first = (e as { errors?: { message?: string; errorType?: string }[] }).errors?.[0];
  reportClientError(where, first?.message ?? 'Error del servidor', undefined, first?.errorType);
}

let installed = false;
/** Catch uncaught JS errors (crashes) app-wide. */
export function installGlobalErrorHandler() {
  if (installed) return;
  installed = true;
  const EU = (globalThis as { ErrorUtils?: { getGlobalHandler: () => (e: Error, fatal?: boolean) => void; setGlobalHandler: (h: (e: Error, fatal?: boolean) => void) => void } }).ErrorUtils;
  if (!EU) return;
  const prev = EU.getGlobalHandler();
  EU.setGlobalHandler((error, fatal) => {
    reportClientError(currentScreen, error?.message ?? String(error), error?.stack, fatal ? 'FATAL' : 'JS');
    prev?.(error, fatal);
  });
}
