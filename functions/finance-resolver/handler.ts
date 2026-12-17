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
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { generateId, now, generateSpeiReference } from "../shared/utils.js";

// ─── Auth helpers ───────────────────────────────────────────

const ADMIN_ONLY = new Set([
  "setFinanceConfig",
  "createCharge",
  "generateMonthlyCharges",
  "registerPayment",
  "applyLateFees",
  "listCharges",
  "listPayments",
  "listBalances",
  "getFinanceSummary",
  "listPaymentReceipts",
  "reviewPaymentReceipt",
]);

function callerGroups(event: AppSyncResolverEvent): string[] {
  const id = (event.identity || {}) as { groups?: string[]; claims?: Record<string, unknown> };
  if (Array.isArray(id.groups)) return id.groups;
  const c = id.claims?.["cognito:groups"];
  if (Array.isArray(c)) return c as string[];
  if (typeof c === "string") return c.split(",");
  return [];
}

function requireAdmin(event: AppSyncResolverEvent): void {
  if (!callerGroups(event).includes("admins")) {
    throw new Error("Unauthorized: this operation requires the 'admins' group");
  }
}

function claim(event: AppSyncResolverEvent, name: string): string | undefined {
  const v = ((event.identity || {}) as { claims?: Record<string, unknown> }).claims?.[name];
  return typeof v === "string" && v ? v : undefined;
}

/** Resident identity from the Cognito token — never trust client-sent ids. */
function requireResident(event: AppSyncResolverEvent): { buildingId: string; residentId: string } {
  const buildingId = claim(event, "custom:buildingId");
  const residentId = claim(event, "custom:residentId");
  if (!callerGroups(event).includes("residentes") || !buildingId || !residentId) {
    throw new Error("Unauthorized: requires resident account linked to a unit");
  }
  return { buildingId, residentId };
}

function callerSub(event: AppSyncResolverEvent): string {
  return (event.identity as { sub?: string })?.sub ?? "system";
}

// ─── Handler ────────────────────────────────────────────────

export const handler = async (event: AppSyncResolverEvent): Promise<unknown> => {
  const field = event.info.fieldName;
  const args = event.arguments as Record<string, unknown>;

  if (ADMIN_ONLY.has(field)) requireAdmin(event);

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
    case "listCharges":
      return listCharges(args as Record<string, unknown>);
    case "listUnitCharges":
      return listUnitCharges(args.unitId as string, args.limit as number, args.nextToken as string);
    case "listPayments":
      return listPayments(args as Record<string, unknown>);
    case "listUnitPayments":
      return listUnitPayments(args.unitId as string, args.limit as number, args.nextToken as string);
    case "getUnitBalance":
      return getUnitBalance(args.buildingId as string, args.unitId as string);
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
  const timestamp = now();
  const item: FinanceConfigItem = {
    PK: PK.building(input.buildingId),
    SK: SK.financeConfig,
    entityType: "FINANCE_CONFIG",
    buildingId: input.buildingId,
    monthlyFee: input.monthlyFee,
    gracePeriodDays: input.gracePeriodDays ?? 10,
    lateFeePercent: input.lateFeePercent ?? 5,
    bankName: input.bankName,
    bankClabe: input.bankClabe,
    bankHolder: input.bankHolder,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return item;
}

// ─── Charges ────────────────────────────────────────────────

async function createCharge(input: CreateChargeInput): Promise<ChargeItem> {
  const unitInfo = await getUnitInfo(input.buildingId, input.unitId);
  const id = generateId();
  const timestamp = now();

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
    status: ChargeStatus.PENDING,
    description: input.description,
    amount: input.amount,
    lateFee: 0,
    totalDue: input.amount,
    period: input.period,
    dueDate: input.dueDate,
    paidAmount: 0,
    createdAt: timestamp,
  };

  await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await updateBalance(input.buildingId, input.unitId, input.amount, unitInfo);
  return item;
}

async function generateMonthlyCharges(input: GenerateMonthlyChargesInput): Promise<number> {
  const config = await getFinanceConfig(input.buildingId);
  if (!config) throw new NotFoundError("FinanceConfig", input.buildingId);

  const units = await getAllUnits(input.buildingId);
  let count = 0;

  for (const unit of units) {
    const existing = await findCharge(input.buildingId, unit.id, input.period, "MONTHLY");
    if (existing) continue;

    await createCharge({
      buildingId: input.buildingId,
      unitId: unit.id,
      type: ChargeType.MONTHLY,
      description: `Cuota de mantenimiento ${input.period}`,
      amount: config.monthlyFee,
      dueDate: input.dueDate,
      period: input.period,
    });
    count++;
  }
  return count;
}

async function findCharge(
  buildingId: string,
  unitId: string,
  period: string,
  type: string
): Promise<ChargeItem | undefined> {
  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: {
        ":pk": `UNIT#${unitId}`,
        ":sk": `CHG#${period}`,
      },
    })
  );
  return (Items as ChargeItem[] | undefined)?.find((c) => c.type === type);
}

// ─── Payments ───────────────────────────────────────────────

async function registerPayment(input: RegisterPaymentInput, registeredBy: string): Promise<PaymentItem> {
  if (input.amount <= 0) throw new ValidationError("Amount must be positive");

  const unitInfo = await getUnitInfo(input.buildingId, input.unitId);
  const id = generateId();
  const timestamp = now();
  const period = timestamp.slice(0, 7); // YYYY-MM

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

  if (input.chargeId) {
    await applyPaymentToCharge(input.buildingId, input.chargeId, input.amount, timestamp);
  }

  await updateBalance(input.buildingId, input.unitId, -input.amount, unitInfo, timestamp);
  return item;
}

async function applyPaymentToCharge(
  buildingId: string,
  chargeId: string,
  amount: number,
  paidAt: string
): Promise<void> {
  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(buildingId), SK: SK.charge(chargeId) },
      UpdateExpression: "SET paidAmount = paidAmount + :amt, paidAt = :at, #s = if_not_exists(#s, :pending)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":amt": amount, ":at": paidAt, ":pending": ChargeStatus.PENDING },
      ReturnValues: "ALL_NEW",
    })
  );
  if (!Attributes) return;
  const charge = Attributes as ChargeItem;
  const newStatus =
    charge.paidAmount >= charge.totalDue ? ChargeStatus.PAID : ChargeStatus.PARTIAL;
  if (charge.status !== newStatus) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK.charge(chargeId) },
        UpdateExpression: "SET #s = :s",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": newStatus },
      })
    );
  }
}

// ─── Late Fees ──────────────────────────────────────────────

async function applyLateFees(buildingId: string): Promise<number> {
  const config = await getFinanceConfig(buildingId);
  if (!config) throw new NotFoundError("FinanceConfig", buildingId);

  const today = new Date().toISOString().slice(0, 10);
  const charges = await getAllPendingCharges(buildingId);
  let count = 0;

  for (const charge of charges) {
    if (charge.status !== ChargeStatus.PENDING && charge.status !== ChargeStatus.PARTIAL) continue;
    if (charge.lateFee > 0) continue; // already applied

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

async function listBalances(buildingId: string): Promise<{ items: UnitBalanceItem[] }> {
  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": PK.building(buildingId),
        ":sk": SK.balancePrefix,
      },
    })
  );
  return { items: (Items as UnitBalanceItem[]) ?? [] };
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

  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.chargePrefix },
      Limit: limit ?? 200,
    })
  );
  let items = (Items as ChargeItem[]) ?? [];
  if (status) items = items.filter((c) => c.status === status);
  return { items };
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

  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": SK.paymentPrefix },
      ScanIndexForward: false,
      Limit: limit ?? 200,
    })
  );
  return { items: (Items as PaymentItem[]) ?? [] };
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
  const { items: charges } = await listCharges({ buildingId, period, limit: 1000 });

  let totalCharged = 0;
  let totalCollected = 0;
  let totalPending = 0;
  let totalOverdue = 0;
  let unitsPaid = 0;
  let unitsOverdue = 0;

  for (const c of charges) {
    totalCharged += c.totalDue;
    totalCollected += c.paidAmount;
    if (c.status === ChargeStatus.PAID) unitsPaid++;
    if (c.status === ChargeStatus.OVERDUE) {
      unitsOverdue++;
      totalOverdue += c.totalDue - c.paidAmount;
    }
    if (c.status === ChargeStatus.PENDING || c.status === ChargeStatus.PARTIAL) {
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
  };
}

// ─── Payment receipts (proof of transfer/deposit) ───────────

const s3 = new S3Client({});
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
  note?: string | null;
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
    throw new ValidationError("Invalid uploadKey");
  }
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!(amount > 0) || amount > 1_000_000) throw new ValidationError("El monto no es válido.");
  if (!YMD.test(input.paidDate || "")) throw new ValidationError("paidDate must be YYYY-MM-DD");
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
  if (!input.approve && !note) throw new ValidationError("Escribe el motivo del rechazo.");
  const reviewedAt = now();

  // Claim the receipt atomically so it can't be approved twice.
  let claimed: PaymentReceiptItem;
  try {
    const { Attributes } = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key,
        ConditionExpression: "attribute_exists(PK) AND #s = :pending",
        UpdateExpression: "SET #s = :s, reviewedBy = :by, reviewedAt = :at" + (note ? ", reviewNote = :n" : ""),
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":pending": "PENDING",
          ":s": input.approve ? "APPROVED" : "REJECTED",
          ":by": reviewer,
          ":at": reviewedAt,
          ...(note ? { ":n": note } : {}),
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

  if (!input.approve) return receiptOut(claimed);

  const amount = input.amount != null ? Math.round(Number(input.amount) * 100) / 100 : claimed.amount;
  try {
    if (!(amount > 0)) throw new ValidationError("El monto no es válido.");
    const payment = await registerPayment(
      {
        buildingId: claimed.buildingId,
        unitId: claimed.unitId,
        chargeId: input.chargeId || (await oldestOpenChargeId(claimed.unitId)),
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
        UpdateExpression: "SET paymentId = :p, amount = :a",
        ExpressionAttributeValues: { ":p": payment.id, ":a": amount },
        ReturnValues: "ALL_NEW",
      })
    );
    return receiptOut(Attributes as PaymentReceiptItem);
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
}

/** Oldest unpaid charge of a unit, so an approved receipt settles it. */
async function oldestOpenChargeId(unitId: string): Promise<string | undefined> {
  const { items } = await listUnitCharges(unitId, 100);
  return items
    .filter((c) => c.status === ChargeStatus.PENDING || c.status === ChargeStatus.OVERDUE || c.status === ChargeStatus.PARTIAL)
    .sort((x, y) => x.dueDate.localeCompare(y.dueDate))[0]?.id;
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
