/**
 * Modules the current building contracted (its plan), for any role.
 * listBuildings returns the caller's own building(s) with their plan: the
 * resident's or guard's building, or the ones an administrator manages.
 *
 * Until the plan is known every module counts as on, so nothing flickers away
 * on a slow connection; the backend refuses what isn't contracted anyway
 * (MODULE_DISABLED).
 */
import { useAuth } from './useAuth';
import { useBuildings } from '../../components/admin/kit';

export type ModuleKey =
  | 'PACKAGES'
  | 'VISITS'
  | 'AMENITIES'
  | 'COMMUNITY'
  | 'ASSEMBLIES'
  | 'FINANCE'
  | 'ASSISTANT'
  | 'ADMIN_ASSISTANT';

/** Same names as the landing calculator. */
export const MODULE_NAMES: Record<string, string> = {
  PACKAGES: 'Paquetes',
  VISITS: 'Visitas',
  AMENITIES: 'Amenidades',
  COMMUNITY: 'Avisos y reportes',
  ASSEMBLIES: 'Asambleas',
  FINANCE: 'Finanzas',
  ASSISTANT: 'Asistente IA (residentes)',
  ADMIN_ASSISTANT: 'Asistente IA (administración)',
};

export function useModules() {
  const { user } = useAuth();
  const { buildings } = useBuildings();
  const list = buildings?.find((b) => b.id === user?.buildingId)?.plan?.modules ?? null;
  const has = (m: ModuleKey) => (list ? list.includes(m) : true);
  return { modules: list, known: !!list, has };
}

/** True when an API error is "your building didn't contract this". */
export const isModuleDisabled = (e: unknown) =>
  /no tiene contratado el módulo/i.test(String((e as any)?.errors?.[0]?.message ?? (e as any)?.message ?? e));
