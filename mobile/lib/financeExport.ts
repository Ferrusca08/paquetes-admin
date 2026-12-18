/**
 * Finance export for the admin app: builds a CSV (UTF-8 with BOM so Excel
 * keeps accents) of charges, payments or balances and opens the share sheet.
 */
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { adminClient } from '../components/admin/kit';
import { adminListBalances, adminListCharges, adminListPayments } from './graphql/admin';

export type ExportKind = 'charges' | 'payments' | 'balances';
export type ExportRange = { from: string; to: string } | null; // YYYY-MM inclusive; null = everything

const STATUS_ES: Record<string, string> = {
  PENDING: 'En tiempo',
  PARTIAL: 'Parcial',
  OVERDUE: 'Vencido',
  PAID: 'Pagado',
  WAIVED: 'Condonado',
};
const STANDING_ES: Record<string, string> = {
  AL_CORRIENTE: 'Al corriente',
  EN_TIEMPO: 'En tiempo',
  CON_ADEUDO: 'Con adeudo',
  A_FAVOR: 'Saldo a favor',
};
const METHOD_ES: Record<string, string> = { SPEI: 'SPEI', CASH: 'Efectivo', CHECK: 'Cheque', DEPOSIT: 'Depósito', OTHER: 'Otro' };

async function fetchAll<T>(query: string, field: string, variables: Record<string, unknown>): Promise<T[]> {
  const out: T[] = [];
  let nextToken: string | null = null;
  do {
    const r = (await adminClient.graphql({ query, variables: { ...variables, limit: 500, nextToken } })) as {
      data: Record<string, { items: T[]; nextToken?: string | null }>;
    };
    out.push(...r.data[field].items);
    nextToken = r.data[field].nextToken ?? null;
  } while (nextToken);
  return out;
}

const cell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(Math.round(v * 100) / 100);
  const s = String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (header: string[], rows: unknown[][]) => '﻿' + [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
const ymd = (iso?: string | null) => (iso ? iso.slice(0, 10) : '');
const inRange = (period: string, range: ExportRange) => !range || (period >= range.from && period <= range.to);

export async function buildFinanceCsv(buildingId: string, kind: ExportKind, range: ExportRange) {
  if (kind === 'charges') {
    const items = (await fetchAll<any>(adminListCharges, 'listCharges', { buildingId }))
      .filter((c) => inRange(c.period, range))
      .sort((a, b) => a.period.localeCompare(b.period) || `${a.towerName}${a.unitNumber}`.localeCompare(`${b.towerName}${b.unitNumber}`, 'es', { numeric: true }));
    return {
      count: items.length,
      csv: toCsv(
        ['Periodo', 'Torre', 'Departamento', 'Residente', 'Tipo', 'Concepto', 'Monto', 'Recargo', 'Total', 'Pagado', 'Pendiente', 'Condonado', 'Estatus', 'Días de atraso', 'Vencimiento', 'Fecha de pago', 'Nota de estatus'],
        items.map((c) => {
          const pending = c.status === 'WAIVED' ? 0 : Math.max(0, c.totalDue - (c.paidAmount ?? 0));
          const late = (c.status === 'PENDING' || c.status === 'PARTIAL') && c.daysOverdue > 0;
          return [
            c.period, c.towerName, c.unitNumber, c.residentName, c.type === 'MONTHLY' ? 'Cuota' : 'Extraordinario', c.description,
            c.amount, c.lateFee ?? 0, c.totalDue, c.paidAmount ?? 0, pending, c.waivedAmount ?? 0,
            late ? 'Vencido' : STATUS_ES[c.status] ?? c.status, c.daysOverdue ?? 0, c.dueDate, ymd(c.paidAt), c.statusNote,
          ];
        }),
      ),
    };
  }
  if (kind === 'payments') {
    const items = (await fetchAll<any>(adminListPayments, 'listPayments', { buildingId }))
      .filter((p) => inRange(p.createdAt.slice(0, 7), range))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      count: items.length,
      csv: toCsv(
        ['Fecha', 'Torre', 'Departamento', 'Residente', 'Monto', 'Forma de pago', 'Referencia', 'Notas'],
        items.map((p) => [ymd(p.createdAt), p.towerName, p.unitNumber, p.residentName, p.amount, METHOD_ES[p.method] ?? p.method, p.speiReference, p.notes]),
      ),
    };
  }
  const r = (await adminClient.graphql({ query: adminListBalances, variables: { buildingId } })) as { data: { listBalances: { items: any[] } } };
  const items = [...r.data.listBalances.items].sort((a, b) =>
    `${a.towerName}${a.unitNumber}`.localeCompare(`${b.towerName}${b.unitNumber}`, 'es', { numeric: true }),
  );
  return {
    count: items.length,
    csv: toCsv(
      ['Torre', 'Departamento', 'Residente', 'Situación', 'Saldo', 'Adeudo vencido', 'Cargos abiertos', 'Último pago', 'Referencia SPEI'],
      items.map((b) => [b.towerName, b.unitNumber, b.residentName, STANDING_ES[b.standing] ?? b.standing, b.balance, b.overdueAmount ?? 0, b.openCharges ?? 0, ymd(b.lastPaymentAt), b.speiReference]),
    ),
  };
}

const slug = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** Builds the CSV and opens the system share sheet. Returns how many rows were exported. */
export async function shareFinanceCsv(buildingId: string, buildingName: string, kind: ExportKind, range: ExportRange) {
  const { csv, count } = await buildFinanceCsv(buildingId, kind, range);
  if (!count) return 0;
  const name = { charges: 'cargos', payments: 'pagos', balances: 'saldos' }[kind];
  const span = kind === 'balances' ? new Date().toISOString().slice(0, 10) : range ? (range.from === range.to ? range.from : `${range.from}_a_${range.to}`) : 'historico';
  const uri = `${FileSystem.cacheDirectory}${slug(buildingName) || 'edificio'}_${name}_${span}.csv`;
  await FileSystem.writeAsStringAsync(uri, csv, { encoding: FileSystem.EncodingType.UTF8 });
  if (!(await Sharing.isAvailableAsync())) throw new Error('Compartir no está disponible en este dispositivo.');
  await Sharing.shareAsync(uri, { mimeType: 'text/csv', UTI: 'public.comma-separated-values-text', dialogTitle: 'Exportar finanzas' });
  return count;
}
