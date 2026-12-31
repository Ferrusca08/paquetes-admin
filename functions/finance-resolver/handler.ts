/**
 * UrbantIA — finance-resolver Lambda Handler
 *
 * Multi-resolver for condominium finance: charges, payments, balances, SPEI references.
 *
 * Admin-only: setFinanceConfig, createCharge, generateMonthlyCharges,
 *             registerPayment, applyLateFees, listCharges, listPayments,
 *             listBalances, getFinanceSummary
 *             listPaymentReceipts, reviewPaymentReceipt
 * Resident:   listUnitCharges, listUnitPayments, getUnitBalance,
 *             getReceiptUploadUrl, createPaymentReceipt, listMyPaymentReceipts
 *             (receipt fields take the resident's identity from the token)
 * Both:       getFinanceConfig
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  BatchWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, BUCKET_NAME, PK, SK, GSI1, GSI2, GSI_NAMES } from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  FinanceConfigItem,
  ChargeItem,
  PaymentItem,
  UnitBalanceItem,
  UnitItem,
  ResidentItem,
  SetFinanceConfigInput,
  CreateChargeInput,
  GenerateMonthlyChargesInput,
  RegisterPaymentInput,
  PaymentReceiptItem,
} from "../shared/types.js";
import { ChargeStatus, ChargeType, PaymentMethod } from "../shared/types.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "../shared/errors.js";
import { authorize, inModule, caller, canAdmin, requireResidentCaller, type Policy } from "../shared/authz.js";
import { listBuildingResidents } from "../shared/accounts.js";
import { generateId, now, generateSpeiReference } from "../shared/utils.js";

import { withErrorLog } from "../shared/errlog.js";
// ─── Auth helpers ───────────────────────────────────────────

// Who may call each field (deny by default — see shared/authz.ts).
const POLICY: Policy = inModule("FINANCE", {
  getFinanceConfig: "member", // residents need the bank details to pay
  getUnitBalance: "member", // residents: only their own unit (checked below)
  listUnitCharges: "authenticated", // handler: own unit, or admin of the unit's building
  listUnitPayments: "authenticated", // handler: same
  getReceiptUploadUrl: "resident",
  createPaymentReceipt: "resident",
  listMyPaymentReceipts: "resident",
  setFinanceConfig: "admin",
  createCharge: "admin",
  generateMonthlyCharges: "admin",
  registerPayment: "admin",
  applyLateFees: "admin",
  setUnitFees: "admin",
  setChargeStatus: "admin",
  listCharges: "admin",
  listPayments: "admin",
  listBalances: "admin",
  getFinanceSummary: "admin",
  listPaymentReceipts: "admin",
  reviewPaymentReceipt: "admin",
});

/** Resident identity from the Cognito token — never trust client-sent ids. */
function requireResident(event: AppSyncResolverEvent): { buildingId: string; residentId: string } {
  const { buildingId, residentId } = requireResidentCaller(event);
  return { buildingId, residentId };
}

/** A resident may only read their own unit's finances. */
async function requireOwnUnit(event: AppSyncResolverEvent, unitId: string): Promise<void> {
  const { buildingId, residentId } = requireResidentCaller(event);
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } }),
  );
  if ((r.Item as { unitId?: string } | undefined)?.unitId !== unitId) {
    throw new UnauthorizedError("Solo puedes ver el estado de cuenta de tu departamento.");
  }
}

/**
 * Unit-wide lists are keyed by unit only (GSI1 UNIT#<id>). Residents: their own
 * unit. Anyone else: admin of the building the rows belong to.
 */
async function requireUnitReader(event: AppSyncResolverEvent, unitId: string, rows: { buildingId: string }[]) {
  const c = caller(event);
  if (c.isResident && !c.isAdmin && !c.isSuperAdmin) return requireOwnUnit(event, unitId);
  for (const b of new Set(rows.map((r) => r.buildingId))) {
    if (!(await canAdmin(c, b))) throw new UnauthorizedError("No administras este edificio.");
  }
}

function callerSub(event: AppSyncResolverEvent): string {
  return (event.identity as { sub?: string })?.sub ?? "system";
}

// ─── Handler ────────────────────────────────────────────────

const run = async (event: AppSyncResolverEvent): Promise<unknown> => {
  const field = event.info.fieldName;
  const args = event.arguments as Record<string, unknown>;

  await authorize(event, POLICY);

  switch (field) {
    case "getFinanceConfig":
      return getFinanceConfig(args.buildingId as string);
    case "setFinanceConfig":
      return setFinanceConfig(args.input as SetFinanceConfigInput, callerSub(event));
    case "createCharge":
      return createCharge(args.input as CreateChargeInput);
    case "generateMonthlyCharges":
      return generateMonthlyCharges(args.input as GenerateMonthlyChargesInput);
    case "registerPayment":
      return registerPayment(args.input as RegisterPaymentInput, callerSub(event));
    case "applyLateFees":
      return applyLateFees(args.buildingId as string);
    case "setUnitFees":
      return setUnitFees(args.buildingId as string, args.items as UnitFeeInput[]);
    case "setChargeStatus":
      return setChargeStatus(args.input as SetChargeStatusInput, callerSub(event));
    case "listCharges": {
      const res = await listCharges(args as Record<string, unknown>);
      return { ...res, items: await decorateCharges(args.buildingId as string, res.items) };
    }
    case "listUnitCharges": {
      const res = await listUnitCharges(args.unitId as string, args.limit as number, args.nextToken as string);
      await requireUnitReader(event, args.unitId as string, res.items);
      const bid = res.items[0]?.buildingId;
      return bid ? { ...res, items: await decorateCharges(bid, res.items) } : res;
    }
    case "listPayments":
      return listPayments(args as Record<string, unknown>);
    case "listUnitPayments": {
      const res = await listUnitPayments(args.unitId as string, args.limit as number, args.nextToken as string);
      await requireUnitReader(event, args.unitId as string, res.items);
      return res;
    }
    case "getUnitBalance": {
      const c = caller(event);
      if (!(await canAdmin(c, args.buildingId as string))) await requireOwnUnit(event, args.unitId as string);
      return withFee(await getUnitBalance(args.buildingId as string, args.unitId as string));
    }
    case "listBalances":
      return listBalances(args.buildingId as string);
    case "getFinanceSummary":
      return getFinanceSummary(args.buildingId as string, args.period as string);
    case "getReceiptUploadUrl":
      return getReceiptUploadUrl(event, args.fileExtension as string);
    case "createPaymentReceipt":
      return createPaymentReceipt(event, args.input as CreatePaymentReceiptInput);
    case "listMyPaymentReceipts":
      return listMyPaymentReceipts(event);
    case "listPaymentReceipts":
      return listPaymentReceipts(args.buildingId as string, args.status as string | undefined);
    case "reviewPaymentReceipt":
      return reviewPaymentReceipt(args.input as ReviewPaymentReceiptInput, callerSub(event));
    default:
      throw new Error(`Unknown field: ${field}`);
  }
};

// ─── Finance Config ─────────────────────────────────────────

async function getFinanceConfig(buildingId: string): Promise<FinanceConfigItem | null> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.financeConfig } })
  );
  return (Item as FinanceConfigItem) ?? null;
}

async function setFinanceConfig(input: SetFinanceConfigInput, _caller: string): Promise<FinanceConfigItem> {
  const between = (v: number | undefined | null, max: number) => v == null || (Number.isFinite(v) && v >= 0 && v <= max);
  if (!(input.monthlyFee > 0) || input.monthlyFee > 1_000_000) throw new ValidationError("La cuota general no es válida.");
  if (!between(input.gracePeriodDays, 90)) throw new ValidationError("Los días de gracia deben estar entre 0 y 90.");
  if (!between(input.lateFeePercent, 100)) throw new ValidationError("El recargo debe estar entre 0 y 100%.");
  const clabe = input.bankClabe?.replace(/\s/g, "");
  if (clabe && !/^\d{18}$/.test(clabe)) throw new ValidationError("La CLABE debe tener 18 dígitos.");
  const phone = input.adminPhone?.replace(/[^\d+]/g, "");
  if (phone && !/^\+?\d{10,13}$/.test(phone)) throw new ValidationError("El teléfono de la administración debe tener 10 dígitos.");
  const timestamp = now();
  const previous = await getFinanceConfig(input.buildingId);
  const item: FinanceConfigItem = {
    PK: PK.building(input.buildingId),
    SK: SK.financeConfig,
    entityType: "FINANCE_CONFIG",
    buildingId: input.buildingId,
    monthlyFee: input.monthlyFee,
    gracePeriodDays: input.gracePeriodDays ?? 10,
    lateFeePercent: input.lateFeePercent ?? 5,
    bankName: input.bankName,
    bankClabe: clabe || undefined,
    bankHolder: input.bankHolder,
    // Older panels don't send it: keep the one there is.
    adminPhone: input.adminPhone === undefined ? previous?.adminPhone : phone || undefined,
    createdAt: previous?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return item;
}

// ─── Charges ────────────────────────────────────────────────

type UnitInfo = { towerName: string; unitNumber: string; residentName: string };

/**
 * `credit`: money the unit already had in its favor, applied to this charge.
 * `id`: fixed id, so the same charge can't be created twice.
 */
async function createCharge(input: CreateChargeInput, opts: { credit?: number; id?: string; info?: UnitInfo } = {}): Promise<ChargeItem> {
  if (!(input.amount > 0)) throw new ValidationError("El monto debe ser mayor a cero.");
  const unitInfo = opts.info ?? (await getUnitInfo(input.buildingId, input.unitId));
  const id = opts.id ?? generateId();
  const credit = opts.credit ?? 0;
  const timestamp = now();
  const covered = round2(Math.min(Math.max(0, credit), input.amount));

  const item: ChargeItem = {
    PK: PK.building(input.buildingId),
    SK: SK.charge(id),
    ...GSI1.chargeByUnit(input.unitId, input.period, id),
    ...GSI2.chargeByBuilding(input.buildingId, input.period, unitInfo.unitNumber, id),
    entityType: "CHARGE",
    id,
    buildingId: input.buildingId,
    unitId: input.unitId,
    towerName: unitInfo.towerName,
    unitNumber: unitInfo.unitNumber,
    residentName: unitInfo.residentName,
    type: input.type,
    status: covered <= 0 ? ChargeStatus.PENDING : covered >= input.amount ? ChargeStatus.PAID : ChargeStatus.PARTIAL,
    description: input.description,
    amount: input.amount,
    lateFee: 0,
    totalDue: input.amount,
    period: input.period,
    dueDate: input.dueDate,
    paidAmount: covered,
    ...(covered > 0 ? { paidAt: timestamp } : {}),
    createdAt: timestamp,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item, ConditionExpression: "attribute_not_exists(PK)" }));
  await updateBalance(input.buildingId, input.unitId, input.amount, unitInfo);
  return item;
}

async function generateMonthlyCharges(input: GenerateMonthlyChargesInput): Promise<number> {
  const config = await getFinanceConfig(input.buildingId);
  if (!config) throw new NotFoundError("FinanceConfig", input.buildingId);

  const units = await getAllUnits(input.buildingId);
  // A negative balance is money in favor not tied to any charge. Use it here;
  // otherwise whoever paid in advance shows as owing and gets a late fee.
  const balances = await getAllBalances(input.buildingId);
  const credit = new Map(balances.map((b) => [b.unitId, Math.max(0, -b.balance)]));
  const charged = new Set((await getPeriodCharges(input.buildingId, input.period)).filter((c) => c.type === ChargeType.MONTHLY).map((c) => c.unitId));
  const residentOf = new Map<string, string>();
  for (const r of await listBuildingResidents(input.buildingId)) if (!residentOf.has(r.unitId)) residentOf.set(r.unitId, r.fullName);

  let count = 0;
  const createFor = async (unit: UnitItem) => {
    const amount = unit.monthlyFee ?? config.monthlyFee;
    if (!(amount > 0) || charged.has(unit.id)) return;
    try {
      await createCharge(
        {
          buildingId: input.buildingId,
          unitId: unit.id,
          type: ChargeType.MONTHLY,
          description: `Cuota de mantenimiento ${input.period}`,
          amount,
          dueDate: input.dueDate,
          period: input.period,
        },
        {
          credit: credit.get(unit.id),
          id: `monthly-${input.period}-${unit.id}`,
          info: { towerName: unit.towerName ?? "", unitNumber: unit.number, residentName: residentOf.get(unit.id) ?? "Sin residente" },
        },
      );
      count++;
    } catch (e) {
      // Two people generated the same month at once: the first one counts.
      if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
    }
  };
  // In groups: one by one, a building of 200+ apartments ran out of time halfway.
  for (let i = 0; i < units.length; i += 15) await Promise.all(units.slice(i, i + 15).map(createFor));
  return count;
}

// ─── Payments ───────────────────────────────────────────────

async function registerPayment(input: RegisterPaymentInput, registeredBy: string): Promise<PaymentItem> {
  if (!(input.amount > 0)) throw new ValidationError("El monto debe ser mayor a cero.");

  const unitInfo = await getUnitInfo(input.buildingId, input.unitId);
  const id = generateId();
  const timestamp = now();
  const period = mxToday().slice(0, 7); // the month in Mexico, not in UTC

  const item: PaymentItem = {
    PK: PK.building(input.buildingId),
    SK: SK.payment(id),
    ...GSI1.paymentByUnit(input.unitId, timestamp),
    ...GSI2.paymentByBuilding(input.buildingId, period, timestamp),
    entityType: "PAYMENT",
    id,
    buildingId: input.buildingId,
    unitId: input.unitId,
    chargeId: input.chargeId,
    towerName: unitInfo.towerName,
    unitNumber: unitInfo.unitNumber,
    residentName: unitInfo.residentName,
    amount: input.amount,
    method: input.method,
    speiReference: input.speiReference,
    notes: input.notes,
    registeredBy,
    createdAt: timestamp,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));

  await settleCharges(input.buildingId, input.unitId, input.amount, input.chargeId, timestamp);

  await updateBalance(input.buildingId, input.unitId, -input.amount, unitInfo, timestamp);
  return item;
}

/**
 * Applies a payment to what the unit owes: first the charge it was meant for,
 * then the oldest ones. Whatever is left stays as money in favor (the balance
 * goes negative). Without this, someone who paid two months at once kept one
 * month open and got a late fee.
 */
async function settleCharges(buildingId: string, unitId: string, amount: number, firstId: string | undefined, paidAt: string) {
  const open = (await allUnitCharges(unitId)).filter((c) => c.buildingId === buildingId && isOpen(c));
  open.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const ids = [...new Set([...(firstId ? [firstId] : []), ...open.map((c) => c.id)])];
  let left = round2(amount);
  for (const id of ids) {
    if (left <= 0) break;
    left = round2(left - (await payCharge(buildingId, unitId, id, left, paidAt)));
  }
}

const isOpen = (c: ChargeItem) => c.status !== ChargeStatus.PAID && c.status !== ChargeStatus.WAIVED && c.totalDue - (c.paidAmount || 0) > 0;

/** Pays up to `available` of one charge and returns how much it took. */
async function payCharge(buildingId: string, unitId: string, chargeId: string, available: number, paidAt: string): Promise<number> {
  const Key = { PK: PK.building(buildingId), SK: SK.charge(chargeId) };
  for (let tries = 0; tries < 4; tries++) {
    const { Item } = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key, ConsistentRead: true }));
    const c = Item as ChargeItem | undefined;
    if (!c || c.unitId !== unitId || !isOpen(c)) return 0;
    const paid = c.paidAmount || 0;
    const take = round2(Math.min(available, c.totalDue - paid));
    const total = round2(paid + take);
    try {
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key,
          UpdateExpression: "SET paidAmount = :p, paidAt = :at, #s = :s",
          // Someone else paid or changed it meanwhile → read it again.
          ConditionExpression: "paidAmount = :was AND totalDue = :due",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":p": total, ":at": paidAt, ":was": c.paidAmount, ":due": c.totalDue,
            ":s": total >= c.totalDue ? ChargeStatus.PAID : ChargeStatus.PARTIAL,
          },
        })
      );
      return take;
    } catch (e) {
      if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
    }
  }
  throw new ValidationError("El cargo cambió mientras se registraba el pago. Intenta de nuevo.");
}

async function allUnitCharges(unitId: string): Promise<ChargeItem[]> {
  const out: ChargeItem[] = [];
  let nextToken: string | undefined;
  do {
    const r = await listUnitCharges(unitId, 200, nextToken);
    out.push(...r.items);
    nextToken = r.nextToken;
  } while (nextToken);
  return out;
}

async function getPeriodCharges(buildingId: string, period: string): Promise<ChargeItem[]> {
  const out: ChargeItem[] = [];
  let nextToken: string | undefined;
  do {
    const r = await listCharges({ buildingId, period, limit: 1000, nextToken });
    out.push(...r.items);
    nextToken = r.nextToken;
  } while (nextToken);
  return out;
}

// ─── Late Fees ──────────────────────────────────────────────

async function applyLateFees(buildingId: string): Promise<number> {
  const config = await getFinanceConfig(buildingId);
  if (!config) throw new NotFoundError("FinanceConfig", buildingId);

  const today = mxToday();
  const charges = await getAllPendingCharges(buildingId);
  let count = 0;

  for (const charge of charges) {
    if (charge.status !== ChargeStatus.PENDING && charge.status !== ChargeStatus.PARTIAL) continue;
    if (charge.lateFee > 0) continue; // already applied
    if (charge.openingBalance) continue; // the previous system already applied its own

    const due = new Date(charge.dueDate);
    const grace = new Date(due);
    grace.setDate(grace.getDate() + config.gracePeriodDays);

    if (today > grace.toISOString().slice(0, 10)) {
      const lateFee = Math.round(charge.amount * (config.lateFeePercent / 100) * 100) / 100;
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: PK.building(buildingId), SK: SK.charge(charge.id) },
          UpdateExpression: "SET lateFee = :lf, totalDue = :td, #s = :s",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":lf": lateFee,
            ":td": charge.amount + lateFee,
            ":s": ChargeStatus.OVERDUE,
          },
        })
      );
      await updateBalance(buildingId, charge.unitId, lateFee);
      count++;
    }
  }
  return count;
}

// ─── Balances ───────────────────────────────────────────────

async function updateBalance(
  buildingId: string,
  unitId: string,
  delta: number,
  unitInfo?: { towerName: string; unitNumber: string; residentName: string },
  paymentAt?: string
): Promise<void> {
  const info = unitInfo ?? (await getUnitInfo(buildingId, unitId));
  const speiRef = generateSpeiReference(buildingId, unitId);
  const timestamp = now();

  const updateExpr = paymentAt
    ? "SET balance = if_not_exists(balance, :zero) + :d, updatedAt = :ts, towerName = :tn, unitNumber = :un, residentName = :rn, speiReference = :ref, buildingId = :bid, unitId = :uid, entityType = :et, lastPaymentAt = :lp"
    : "SET balance = if_not_exists(balance, :zero) + :d, updatedAt = :ts, towerName = :tn, unitNumber = :un, residentName = :rn, speiReference = :ref, buildingId = :bid, unitId = :uid, entityType = :et";

  const values: Record<string, unknown> = {
    ":d": delta,
    ":zero": 0,
    ":ts": timestamp,
    ":tn": info.towerName,
    ":un": info.unitNumber,
    ":rn": info.residentName,
    ":ref": speiRef,
    ":bid": buildingId,
    ":uid": unitId,
    ":et": "BALANCE",
  };
  if (paymentAt) values[":lp"] = paymentAt;

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.balance(unitId) },
      UpdateExpression: updateExpr,
      ExpressionAttributeValues: values,
    })
  );
}

async function getUnitBalance(buildingId: string, unitId: string): Promise<UnitBalanceItem | null> {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.balance(unitId) },
    })
  );
  if (!Item) {
    const speiRef = generateSpeiReference(buildingId, unitId);
    const info = await getUnitInfo(buildingId, unitId);
    return {
      PK: PK.building(buildingId),
      SK: SK.balance(unitId),
      entityType: "BALANCE",
      unitId,
      buildingId,
      towerName: info.towerName,
      unitNumber: info.unitNumber,
      residentName: info.residentName,
      balance: 0,
      speiReference: speiRef,
      updatedAt: now(),
    };
  }
  return Item as UnitBalanceItem;
}

async function getAllBalances(buildingId: string): Promise<UnitBalanceItem[]> {
  const balances: UnitBalanceItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.balancePrefix },
        ExclusiveStartKey: lastKey,
      })
    );
    if (Items) balances.push(...(Items as UnitBalanceItem[]));
    lastKey = LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return balances;
}

async function listBalances(buildingId: string) {
  const balances = await getAllBalances(buildingId);

  // Standing per unit, from its open charges.
  const grace = (await getFinanceConfig(buildingId))?.gracePeriodDays ?? 0;
  const open = new Map<string, { count: number; overdue: number }>();
  for (const c of await getAllOpenCharges(buildingId)) {
    const remaining = round2(c.totalDue - (c.paidAmount || 0));
    if (remaining <= 0) continue;
    const o = open.get(c.unitId) ?? { count: 0, overdue: 0 };
    o.count++;
    if (daysOverdue(c, grace) > 0) o.overdue += remaining;
    open.set(c.unitId, o);
  }
  return {
    items: balances.map((b) => {
      const o = open.get(b.unitId);
      const standing =
        b.balance < 0 && !o ? "A_FAVOR" : o?.overdue ? "CON_ADEUDO" : o?.count || b.balance > 0 ? "EN_TIEMPO" : "AL_CORRIENTE";
      return { ...b, standing, overdueAmount: round2(o?.overdue ?? 0), openCharges: o?.count ?? 0 };
    }),
  };
}

// ─── Fee per apartment ──────────────────────────────────────

interface UnitFeeInput {
  unitId: string;
  /** null = back to the building's general fee. */
  monthlyFee?: number | null;
}

async function setUnitFees(buildingId: string, items: UnitFeeInput[]): Promise<number> {
  if (!items?.length || items.length > 100) throw new ValidationError("Envía entre 1 y 100 departamentos.");
  for (const i of items) {
    if (i.monthlyFee != null && !(Number.isFinite(i.monthlyFee) && i.monthlyFee >= 0 && i.monthlyFee <= 1_000_000)) {
      throw new ValidationError("La cuota no es válida.");
    }
  }
  for (const i of items) {
    const clear = i.monthlyFee == null;
    await docClient
      .send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: PK.building(buildingId), SK: SK.unit(i.unitId) },
          UpdateExpression: clear ? "REMOVE monthlyFee" : "SET monthlyFee = :f",
          ConditionExpression: "attribute_exists(PK)",
          ...(clear ? {} : { ExpressionAttributeValues: { ":f": round2(i.monthlyFee!) } }),
        })
      )
      .catch((e) => {
        if ((e as { name?: string }).name === "ConditionalCheckFailedException") throw new NotFoundError("Unit", i.unitId);
        throw e;
      });
  }
  return items.length;
}

/** Adds what this apartment pays each month (its own fee, or the general one). */
async function withFee(b: UnitBalanceItem | null) {
  if (!b) return b;
  const [unit, config] = await Promise.all([
    docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(b.buildingId), SK: SK.unit(b.unitId) } })),
    getFinanceConfig(b.buildingId),
  ]);
  return { ...b, monthlyFee: (unit.Item as UnitItem | undefined)?.monthlyFee ?? config?.monthlyFee ?? null };
}

// ─── Charge status (manual) ─────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;
const mxToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date());

/** Days past dueDate + grace while the charge still has something to pay. 0 = en tiempo. */
function daysOverdue(c: ChargeItem, graceDays: number): number {
  if (c.status === ChargeStatus.PAID || c.status === ChargeStatus.WAIVED) return 0;
  if (c.totalDue - (c.paidAmount || 0) <= 0 || !YMD.test(c.dueDate || "")) return 0;
  const limit = new Date(`${c.dueDate}T00:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() + graceDays);
  const diff = Math.floor((Date.parse(`${mxToday()}T00:00:00Z`) - limit.getTime()) / 86_400_000);
  return diff > 0 ? diff : 0;
}

async function decorateCharges(buildingId: string, items: ChargeItem[]) {
  if (!items.length) return items;
  const grace = (await getFinanceConfig(buildingId))?.gracePeriodDays ?? 0;
  return items.map((c) => {
    const { statusHistory: _h, ...rest } = c;
    return { ...rest, daysOverdue: daysOverdue(c, grace) };
  });
}

interface SetChargeStatusInput {
  buildingId: string;
  chargeId: string;
  status: ChargeStatus;
  note?: string | null;
  method?: PaymentMethod | null;
  removeLateFee?: boolean | null;
  applyLateFee?: boolean | null;
  dueDate?: string | null;
}

async function setChargeStatus(input: SetChargeStatusInput, by: string) {
  const key = { PK: PK.building(input.buildingId), SK: SK.charge(input.chargeId) };
  const { Item } = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: key }));
  const charge = Item as ChargeItem | undefined;
  if (!charge) throw new NotFoundError("Charge", input.chargeId);

  const to = input.status;
  const from = charge.status;
  const note = input.note?.trim() || undefined;
  if (note && note.length > 300) throw new ValidationError("La nota es demasiado larga.");
  if (to === ChargeStatus.PARTIAL) {
    throw new ValidationError("El estatus Parcial se asigna solo al registrar un pago incompleto.");
  }
  if (to === ChargeStatus.WAIVED && !note) throw new ValidationError("Escribe el motivo de la condonación.");
  const newDue = to === ChargeStatus.PENDING && input.dueDate ? input.dueDate : undefined;
  if (newDue && (!YMD.test(newDue) || newDue < mxToday())) {
    throw new ValidationError("La nueva fecha límite debe ser hoy o posterior.");
  }

  let lateFee = charge.lateFee || 0;
  let totalDue = charge.totalDue;
  const paid = charge.paidAmount || 0;
  let balanceDelta = 0;
  let waivedAmount = charge.waivedAmount || 0;

  // Leaving WAIVED: the forgiven amount is owed again.
  if (from === ChargeStatus.WAIVED && to !== ChargeStatus.WAIVED) {
    balanceDelta += waivedAmount;
    waivedAmount = 0;
  }
  if (input.removeLateFee && lateFee > 0) {
    totalDue = round2(totalDue - lateFee);
    balanceDelta -= lateFee;
    lateFee = 0;
  }
  if (input.applyLateFee && lateFee === 0 && to === ChargeStatus.OVERDUE) {
    const config = await getFinanceConfig(input.buildingId);
    if (!config) throw new NotFoundError("FinanceConfig", input.buildingId);
    lateFee = round2(charge.amount * (config.lateFeePercent / 100));
    totalDue = round2(totalDue + lateFee);
    balanceDelta += lateFee;
  }
  const remaining = round2(totalDue - paid);

  if ((to === ChargeStatus.PENDING || to === ChargeStatus.OVERDUE) && remaining <= 0) {
    throw new ValidationError("Este cargo ya está cubierto. Para reabrirlo, primero corrige el pago.");
  }
  if (to === ChargeStatus.WAIVED) {
    if (from === ChargeStatus.WAIVED) throw new ValidationError("Este cargo ya está condonado.");
    if (remaining <= 0) throw new ValidationError("Este cargo no tiene saldo por condonar.");
    waivedAmount = remaining;
    balanceDelta -= remaining;
  }

  // PAID with something left: register the payment (it also sets the status and the balance).
  const settleWithPayment = to === ChargeStatus.PAID && remaining > 0;
  // When settling, keep an open status; registerPayment flips it to PAID.
  const nextStatus = settleWithPayment ? (from === ChargeStatus.WAIVED ? ChargeStatus.PENDING : from) : to;
  const at = now();
  const entry = { from, to, at, by, ...(note ? { note } : {}) };

  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: key,
      ConditionExpression: "#s = :from",
      UpdateExpression:
        "SET #s = :s, lateFee = :lf, totalDue = :td, waivedAmount = :w, statusChangedAt = :at, " +
        "statusHistory = list_append(if_not_exists(statusHistory, :empty), :h)" +
        (newDue ? ", dueDate = :due" : "") +
        (note ? ", statusNote = :n" : " REMOVE statusNote"),
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":from": from,
        ":s": nextStatus,
        ":lf": lateFee,
        ":td": totalDue,
        ":w": waivedAmount,
        ":at": at,
        ":empty": [],
        ":h": [entry],
        ...(note ? { ":n": note } : {}),
        ...(newDue ? { ":due": newDue } : {}),
      },
      ReturnValues: "ALL_NEW",
    })
  ).catch((e) => {
    if ((e as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ValidationError("El cargo cambió mientras lo editabas. Recarga e intenta de nuevo.");
    }
    throw e;
  });
  if (balanceDelta !== 0) await updateBalance(input.buildingId, charge.unitId, round2(balanceDelta));

  if (settleWithPayment) {
    await registerPayment(
      {
        buildingId: input.buildingId,
        unitId: charge.unitId,
        chargeId: charge.id,
        amount: remaining,
        method: input.method || PaymentMethod.CASH,
        notes: note ? `Marcado como pagado · ${note}` : "Marcado como pagado por la administración",
      } as RegisterPaymentInput,
      by
    );
    const { Item: fresh } = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: key }));
    return (await decorateCharges(input.buildingId, [fresh as ChargeItem]))[0];
  }
  return (await decorateCharges(input.buildingId, [Attributes as ChargeItem]))[0];
}

// ─── Queries ────────────────────────────────────────────────

async function listCharges(args: Record<string, unknown>): Promise<{ items: ChargeItem[]; nextToken?: string }> {
  const { buildingId, period, status, limit, nextToken } = args as {
    buildingId: string;
    period?: string;
    status?: string;
    limit?: number;
    nextToken?: string;
  };

  if (period) {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI2,
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeValues: { ":pk": `BLDG#${buildingId}#CHG#${period}` },
        Limit: limit ?? 200,
        ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
      })
    );
    let items = (Items as ChargeItem[]) ?? [];
    if (status) items = items.filter((c) => c.status === status);
    return {
      items,
      nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
    };
  }

  const { Items, LastEvaluatedKey } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.chargePrefix },
      Limit: limit ?? 200,
      ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
    })
  );
  let items = (Items as ChargeItem[]) ?? [];
  if (status) items = items.filter((c) => c.status === status);
  return {
    items,
    nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
  };
}

async function listUnitCharges(
  unitId: string,
  limit?: number,
  nextToken?: string
): Promise<{ items: ChargeItem[]; nextToken?: string }> {
  const { Items, LastEvaluatedKey } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `UNIT#${unitId}`, ":sk": "CHG#" },
      ScanIndexForward: false,
      Limit: limit ?? 50,
      ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
    })
  );
  return {
    items: (Items as ChargeItem[]) ?? [],
    nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
  };
}

async function listPayments(args: Record<string, unknown>): Promise<{ items: PaymentItem[]; nextToken?: string }> {
  const { buildingId, period, limit, nextToken } = args as {
    buildingId: string;
    period?: string;
    limit?: number;
    nextToken?: string;
  };

  if (period) {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: GSI_NAMES.GSI2,
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeValues: { ":pk": `BLDG#${buildingId}#PAY#${period}` },
        ScanIndexForward: false,
        Limit: limit ?? 200,
        ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
      })
    );
    return {
      items: (Items as PaymentItem[]) ?? [],
      nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
    };
  }

  const { Items, LastEvaluatedKey } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.paymentPrefix },
      ScanIndexForward: false,
      Limit: limit ?? 200,
      ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
    })
  );
  return {
    items: (Items as PaymentItem[]) ?? [],
    nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
  };
}

async function listUnitPayments(
  unitId: string,
  limit?: number,
  nextToken?: string
): Promise<{ items: PaymentItem[]; nextToken?: string }> {
  const { Items, LastEvaluatedKey } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `UNIT#${unitId}`, ":sk": "PAY#" },
      ScanIndexForward: false,
      Limit: limit ?? 50,
      ExclusiveStartKey: nextToken ? JSON.parse(Buffer.from(nextToken, "base64url").toString()) : undefined,
    })
  );
  return {
    items: (Items as PaymentItem[]) ?? [],
    nextToken: LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined,
  };
}

// ─── Finance Summary ────────────────────────────────────────

async function getFinanceSummary(buildingId: string, period: string) {
  const charges = await getPeriodCharges(buildingId, period);
  const grace = (await getFinanceConfig(buildingId))?.gracePeriodDays ?? 0;

  let totalCharged = 0;
  let totalCollected = 0;
  let totalPending = 0;
  let totalOverdue = 0;
  let unitsPaid = 0;
  let unitsOverdue = 0;
  let totalWaived = 0;

  for (const c of charges) {
    if (c.status === ChargeStatus.WAIVED) {
      totalWaived += c.waivedAmount || 0;
      totalCharged += c.totalDue;
      totalCollected += c.paidAmount;
      continue;
    }
    totalCharged += c.totalDue;
    totalCollected += c.paidAmount;
    if (c.status === ChargeStatus.PAID) unitsPaid++;
    // Past due date + grace counts as overdue even before late fees are applied.
    const late = c.status === ChargeStatus.OVERDUE || daysOverdue(c, grace) > 0;
    if (late) {
      unitsOverdue++;
      totalOverdue += c.totalDue - c.paidAmount;
    } else if (c.status === ChargeStatus.PENDING || c.status === ChargeStatus.PARTIAL) {
      totalPending += c.totalDue - c.paidAmount;
    }
  }

  return {
    buildingId,
    period,
    totalCharged: Math.round(totalCharged * 100) / 100,
    totalCollected: Math.round(totalCollected * 100) / 100,
    totalPending: Math.round(totalPending * 100) / 100,
    totalOverdue: Math.round(totalOverdue * 100) / 100,
    unitsTotal: charges.length,
    unitsPaid,
    unitsOverdue,
    totalWaived: Math.round(totalWaived * 100) / 100,
  };
}

// ─── Payment receipts (proof of transfer/deposit) ───────────

const s3 = new S3Client({});
const sns = new SNSClient({});
const RECEIPT_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_RECEIPTS = 10;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

interface CreatePaymentReceiptInput {
  uploadKey: string;
  amount: number;
  paidDate: string;
  method?: PaymentMethod;
  notes?: string | null;
}
interface ReviewPaymentReceiptInput {
  buildingId: string;
  receiptId: string;
  approve: boolean;
  amount?: number | null;
  chargeId?: string | null;
  /** Rejected: short reason (goes in the notice) and its explanation. */
  note?: string | null;
  detail?: string | null;
}

function receiptPrefix(buildingId: string, residentId: string): string {
  return `receipt/${buildingId}/${residentId}/`;
}

async function getReceiptUploadUrl(event: AppSyncResolverEvent, fileExtension: string) {
  const { buildingId, residentId } = requireResident(event);
  const ext = (fileExtension || "").toLowerCase().replace(".", "");
  if (!RECEIPT_EXT[ext]) throw new ValidationError("Formato no permitido. Usa JPG, PNG o WEBP.");
  const uploadKey = `${receiptPrefix(buildingId, residentId)}${generateId()}.${ext}`;
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: BUCKET_NAME, Key: uploadKey }),
    { expiresIn: 300 }
  );
  return { uploadUrl, uploadKey };
}

async function receiptOut(item: PaymentReceiptItem) {
  const ext = item.s3Key.split(".").pop() || "jpg";
  const imageUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: item.s3Key,
      ResponseContentType: RECEIPT_EXT[ext] || "image/jpeg",
    }),
    { expiresIn: 900 }
  );
  const { PK: _pk, SK: _sk, gsi1pk: _g1, gsi1sk: _g2, s3Key: _k, ...rest } = item;
  return { ...rest, imageUrl };
}

async function createPaymentReceipt(event: AppSyncResolverEvent, input: CreatePaymentReceiptInput) {
  const { buildingId, residentId } = requireResident(event);

  const key = input.uploadKey || "";
  const ext = key.split(".").pop()?.toLowerCase() || "";
  if (!key.startsWith(receiptPrefix(buildingId, residentId)) || key.includes("..") || !RECEIPT_EXT[ext]) {
    throw new ValidationError("No reconocemos la foto del comprobante. Súbela de nuevo.");
  }
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!(amount > 0) || amount > 1_000_000) throw new ValidationError("El monto no es válido.");
  if (!YMD.test(input.paidDate || "")) throw new ValidationError("La fecha de pago no es válida.");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date());
  if (input.paidDate > today) throw new ValidationError("La fecha de pago no puede ser futura.");
  const method = input.method === PaymentMethod.DEPOSIT ? PaymentMethod.DEPOSIT : PaymentMethod.SPEI;
  const notes = input.notes?.trim() || undefined;
  if (notes && notes.length > 200) throw new ValidationError("La nota es demasiado larga.");

  // The photo must have actually been uploaded, and be a reasonable size.
  let size = 0;
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
    size = head.ContentLength ?? 0;
  } catch {
    throw new ValidationError("No encontramos la foto del comprobante. Intenta subirla de nuevo.");
  }
  if (size <= 0 || size > MAX_RECEIPT_BYTES) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key })).catch(() => undefined);
    throw new ValidationError("La foto debe pesar menos de 10 MB.");
  }

  const { Item: resident } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.resident(residentId) } })
  );
  const res = resident as ResidentItem | undefined;
  if (!res) throw new NotFoundError("Resident", residentId);

  const pending = (await queryMyReceipts(residentId)).filter((r) => r.status === "PENDING").length;
  if (pending >= MAX_PENDING_RECEIPTS) {
    throw new ValidationError("Tienes demasiados comprobantes en revisión. Espera a que la administración los revise.");
  }

  const id = generateId();
  const createdAt = now();
  const item: PaymentReceiptItem = {
    PK: PK.building(buildingId),
    SK: SK.receipt(id),
    ...GSI1.receiptByResident(residentId, createdAt),
    entityType: "PAYMENT_RECEIPT",
    id,
    buildingId,
    unitId: res.unitId,
    residentId,
    residentName: res.fullName,
    towerName: res.towerName,
    unitNumber: res.unitNumber,
    amount,
    paidDate: input.paidDate,
    method,
    notes,
    s3Key: key,
    status: "PENDING",
    createdAt,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return receiptOut(item);
}

async function queryMyReceipts(residentId: string): Promise<PaymentReceiptItem[]> {
  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": "RCPT#" },
      ScanIndexForward: false,
      Limit: 50,
    })
  );
  return (Items as PaymentReceiptItem[]) ?? [];
}

async function listMyPaymentReceipts(event: AppSyncResolverEvent) {
  const { buildingId, residentId } = requireResident(event);
  const items = (await queryMyReceipts(residentId)).filter((r) => r.buildingId === buildingId);
  return { items: await Promise.all(items.map(receiptOut)) };
}

async function listPaymentReceipts(buildingId: string, status?: string) {
  const items: PaymentReceiptItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.receiptPrefix },
        ExclusiveStartKey: lastKey,
      })
    );
    if (Items) items.push(...(Items as PaymentReceiptItem[]));
    lastKey = LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey && items.length < 1000);
  const filtered = status ? items.filter((r) => r.status === status) : items;
  filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items: await Promise.all(filtered.slice(0, 300).map(receiptOut)) };
}

async function reviewPaymentReceipt(input: ReviewPaymentReceiptInput, reviewer: string) {
  const key = { PK: PK.building(input.buildingId), SK: SK.receipt(input.receiptId) };
  const note = input.note?.trim() || undefined;
  const detail = input.approve ? undefined : input.detail?.trim() || undefined;
  if (!input.approve) {
    if (!note || note.length > 80) throw new ValidationError("Elige el motivo del rechazo.");
    if (!detail || detail.length < 10) throw new ValidationError("Explica con más detalle por qué lo rechazas.");
    if (detail.length > 500) throw new ValidationError("La explicación es demasiado larga.");
  }
  const reviewedAt = now();

  // Claim the receipt atomically so it can't be approved twice.
  let claimed: PaymentReceiptItem;
  try {
    const { Attributes } = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key,
        ConditionExpression: "attribute_exists(PK) AND #s = :pending",
        UpdateExpression: "SET #s = :s, reviewedBy = :by, reviewedAt = :at" + (note ? ", reviewNote = :n" : "") + (detail ? ", reviewDetail = :d" : ""),
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":pending": "PENDING",
          ":s": input.approve ? "APPROVED" : "REJECTED",
          ":by": reviewer,
          ":at": reviewedAt,
          ...(note ? { ":n": note } : {}),
          ...(detail ? { ":d": detail } : {}),
        },
        ReturnValues: "ALL_NEW",
      })
    );
    claimed = Attributes as PaymentReceiptItem;
  } catch (e) {
    if ((e as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ValidationError("Este comprobante ya fue revisado.");
    }
    throw e;
  }

  if (!input.approve) {
    await notifyReview(claimed);
    return receiptOut(claimed);
  }

  const amount = input.amount != null ? Math.round(Number(input.amount) * 100) / 100 : claimed.amount;
  let approved: PaymentReceiptItem;
  try {
    if (!(amount > 0)) throw new ValidationError("El monto no es válido.");
    const charge = await receiptCharge(claimed.unitId, input.chargeId);
    const payment = await registerPayment(
      {
        buildingId: claimed.buildingId,
        unitId: claimed.unitId,
        chargeId: input.chargeId || charge?.id,
        amount,
        method: claimed.method,
        notes: `Comprobante del ${claimed.paidDate}${claimed.notes ? ` · ${claimed.notes}` : ""}`,
      } as RegisterPaymentInput,
      reviewer
    );
    const { Attributes } = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key,
        UpdateExpression: "SET paymentId = :p, amount = :a" + (charge ? ", appliedTo = :c" : "") + (amount !== claimed.amount ? ", sentAmount = :s" : ""),
        ExpressionAttributeValues: {
          ":p": payment.id,
          ":a": amount,
          ...(charge ? { ":c": charge.description } : {}),
          ...(amount !== claimed.amount ? { ":s": claimed.amount } : {}),
        },
        ReturnValues: "ALL_NEW",
      })
    );
    approved = Attributes as PaymentReceiptItem;
  } catch (e) {
    // Release the claim so the admin can retry.
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key,
        UpdateExpression: "SET #s = :pending REMOVE reviewedBy, reviewedAt, reviewNote",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":pending": "PENDING" },
      })
    );
    throw e;
  }
  await notifyReview(approved);
  return receiptOut(approved);
}

/** Tells the resident; the notice opens the record of that receipt. */
async function notifyReview(r: PaymentReceiptItem) {
  if (!process.env.NOTIFICATION_TOPIC_ARN) return;
  await sns
    .send(
      new PublishCommand({
        TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
        Subject: "UrbantIA:RECEIPT_REVIEWED",
        Message: JSON.stringify({
          type: "RECEIPT_REVIEWED", buildingId: r.buildingId, residentId: r.residentId, receiptId: r.id,
          approved: r.status === "APPROVED", amount: r.amount, appliedTo: r.appliedTo, reason: r.status === "REJECTED" ? r.reviewNote : undefined,
        }),
      }),
    )
    .catch((err) => console.error("[finance] RECEIPT_REVIEWED publish failed:", err));
}

/** The charge an approved receipt settles: the chosen one, or the oldest unpaid. */
async function receiptCharge(unitId: string, chosen?: string | null): Promise<ChargeItem | undefined> {
  const charges = await allUnitCharges(unitId);
  if (chosen) return charges.find((c) => c.id === chosen);
  return charges
    .filter((c) => c.status === ChargeStatus.PENDING || c.status === ChargeStatus.OVERDUE || c.status === ChargeStatus.PARTIAL)
    .sort((x, y) => x.dueDate.localeCompare(y.dueDate))[0];
}

// ─── Helpers ────────────────────────────────────────────────

async function getUnitInfo(
  buildingId: string,
  unitId: string
): Promise<{ towerName: string; unitNumber: string; residentName: string }> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.unit(unitId) } })
  );
  const unit = Item as UnitItem | undefined;
  if (!unit) throw new NotFoundError("Unit", unitId);

  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      FilterExpression: "unitId = :uid",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "RES#", ":uid": unitId },
    })
  );
  const resident = (Items as ResidentItem[] | undefined)?.[0];

  return {
    towerName: unit.towerName ?? "",
    unitNumber: unit.number,
    residentName: resident?.fullName ?? "Sin residente",
  };
}

async function getAllUnits(buildingId: string): Promise<UnitItem[]> {
  const items: UnitItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "UNIT#" },
        ExclusiveStartKey: lastKey,
      })
    );
    if (Items) items.push(...(Items as UnitItem[]));
    lastKey = LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return items;
}

async function getAllPendingCharges(buildingId: string): Promise<ChargeItem[]> {
  const items: ChargeItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        FilterExpression: "#s IN (:p, :pa)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":pk": PK.building(buildingId),
          ":sk": SK.chargePrefix,
          ":p": ChargeStatus.PENDING,
          ":pa": ChargeStatus.PARTIAL,
        },
        ExclusiveStartKey: lastKey,
      })
    );
    if (Items) items.push(...(Items as ChargeItem[]));
    lastKey = LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return items;
}

async function getAllOpenCharges(buildingId: string): Promise<ChargeItem[]> {
  const items: ChargeItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const { Items, LastEvaluatedKey } = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        FilterExpression: "#s IN (:p, :pa, :o)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":pk": PK.building(buildingId),
          ":sk": SK.chargePrefix,
          ":p": ChargeStatus.PENDING,
          ":pa": ChargeStatus.PARTIAL,
          ":o": ChargeStatus.OVERDUE,
        },
        ExclusiveStartKey: lastKey,
      })
    );
    if (Items) items.push(...(Items as ChargeItem[]));
    lastKey = LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return items;
}

export const handler = withErrorLog("finance", run);
