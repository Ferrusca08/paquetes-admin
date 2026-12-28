/**
 * Moving a condominium in from another system (UrbantIA console).
 *
 * The console reads the exported file, groups it by apartment and sends small
 * batches here. Every step can be repeated safely: towers, units and residents
 * that exist are reused, and a unit's opening balance is written only once.
 *
 *   - Accounts are created WITHOUT sending the invitation (Cognito's sender
 *     allows 50 emails a day); sendPendingInvitations sends them in groups.
 *   - What a unit owed becomes one charge, "Saldo anterior", that never gets an
 *     automatic late fee: the old system already applied its own.
 *   - What a unit had in its favor only lowers its balance; it is not a payment
 *     received by the building this month.
 */
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { AdminAddUserToGroupCommand, AdminGetUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK, GSI1, GSI2 } from "../shared/constants.js";
import type { ResidentItem, TowerItem, UnitItem } from "../shared/types.js";
import { listBuildingResidents } from "../shared/accounts.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { generateId, generateSpeiReference, normalizeName, now } from "../shared/utils.js";
import { cognito, GROUP_RESIDENTS, USER_POOL_ID, inviteResident, provisionUser } from "./users.js";

export interface ImportUnitsInput {
  buildingId: string;
  balanceDate: string;
  defaultFee?: number | null;
  units: {
    tower: string;
    number: string;
    monthlyFee?: number | null;
    /** Positive = owes, negative = in favor. */
    balance?: number | null;
    residents?: { fullName: string; phone?: string | null; email?: string | null }[] | null;
  }[];
}

export const MAX_UNITS_PER_CALL = 20;
const MAX_AMOUNT = 10_000_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** "Torre A", "torre a" and "A" are the same tower. Mirrored in the console's importador.js. */
export const towerKey = (s: string) =>
  normalizeName(s).replace(/^(torre|tower|edificio|edif\.?|seccion|bloque|manzana)\s+/, "");
export const unitKey = (s: string) =>
  normalizeName(s).replace(/^(departamento|depto\.?|dpto\.?|depa|unidad|apto\.?|casa|no\.|#)\s*(?=\S)/, "").replace(/\s+/g, "");

/** The month before the balances' date, so old debt stays out of the current month's figures. */
export function openingPeriod(balanceDate: string): string {
  const [y, m] = balanceDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

function validate(input: ImportUnitsInput) {
  if (!Array.isArray(input.units) || !input.units.length) throw new ValidationError("No hay departamentos por cargar.");
  if (input.units.length > MAX_UNITS_PER_CALL) throw new ValidationError(`Máximo ${MAX_UNITS_PER_CALL} departamentos por envío.`);
  if (!/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(input.balanceDate || "") || Number.isNaN(Date.parse(input.balanceDate))) {
    throw new ValidationError("La fecha de los saldos no es válida.");
  }
  const amount = (v: unknown, min: number) => v === null || v === undefined || (Number.isFinite(v) && (v as number) >= min && (v as number) <= MAX_AMOUNT);
  if (!amount(input.defaultFee, 0)) throw new ValidationError("La cuota general no es válida.");
  for (const u of input.units) {
    const where = `${clean(u.tower, 60)} ${clean(u.number, 30)}`.trim();
    if (!clean(u.tower, 60) || !clean(u.number, 30)) throw new ValidationError("Hay un departamento sin torre o sin número.");
    if (!amount(u.monthlyFee, 0)) throw new ValidationError(`${where}: la cuota no es válida.`);
    if (!amount(u.balance, -MAX_AMOUNT)) throw new ValidationError(`${where}: el saldo no es válido.`);
  }
}

async function itemsUnder<T>(buildingId: string, prefix: string): Promise<T[]> {
  const out: T[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": prefix },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as T[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

const isConditionFailure = (e: any) =>
  e?.name === "ConditionalCheckFailedException" ||
  (e?.name === "TransactionCanceledException" && (e.CancellationReasons || []).some((r: any) => r?.Code === "ConditionalCheckFailed"));

/** Writes the opening balance once. False when the unit already had one. */
async function setOpeningBalance(buildingId: string, unit: UnitItem, residentName: string, balance: number, date: string): Promise<boolean> {
  const at = now();
  const updateBalance = {
    TableName: TABLE_NAME,
    Key: { PK: PK.building(buildingId), SK: SK.balance(unit.id) },
    ConditionExpression: "attribute_not_exists(openingBalance)",
    UpdateExpression:
      "SET balance = if_not_exists(balance, :zero) + :d, openingBalance = :d, openingDate = :date, updatedAt = :at, " +
      "towerName = :tn, unitNumber = :un, residentName = :rn, speiReference = :ref, buildingId = :b, unitId = :u, entityType = :et",
    ExpressionAttributeValues: {
      ":zero": 0, ":d": balance, ":date": date, ":at": at, ":tn": unit.towerName || "", ":un": unit.number,
      ":rn": residentName, ":ref": generateSpeiReference(buildingId, unit.id), ":b": buildingId, ":u": unit.id, ":et": "BALANCE",
    },
  };
  try {
    if (balance < 0) {
      await docClient.send(new UpdateCommand(updateBalance));
      return true;
    }
    const id = `open-${unit.id}`;
    const period = openingPeriod(date);
    const [y, m, d] = date.split("-");
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE_NAME,
              ConditionExpression: "attribute_not_exists(PK)",
              Item: {
                PK: PK.building(buildingId), SK: SK.charge(id),
                ...GSI1.chargeByUnit(unit.id, period, id),
                ...GSI2.chargeByBuilding(buildingId, period, unit.number, id),
                entityType: "CHARGE", id, buildingId, unitId: unit.id,
                towerName: unit.towerName, unitNumber: unit.number, residentName,
                type: "EXTRAORDINARY", status: "PENDING", description: `Saldo anterior al ${d}/${m}/${y}`,
                amount: balance, lateFee: 0, totalDue: balance, paidAmount: 0,
                period, dueDate: date, openingBalance: true, createdAt: at,
              },
            },
          },
          { Update: updateBalance },
        ],
      }),
    );
    return true;
  } catch (e) {
    if (isConditionFailure(e)) return false;
    throw e;
  }
}

/**
 * Creates the login without emailing it. Null when the email already belongs to
 * someone else (another building, an administrator, a guard).
 */
async function silentAccount(buildingId: string, r: { id: string; fullName: string; email: string; phone?: string }, known: Set<string>) {
  try {
    const sub = await provisionUser({
      email: r.email, phone: r.phone, fullName: r.fullName, group: GROUP_RESIDENTS, silent: true,
      attributes: { "custom:buildingId": buildingId, "custom:residentId": r.id },
    });
    return { id: r.id, sub };
  } catch (e: any) {
    if (e?.name !== "UsernameExistsException") throw e;
    // A previous attempt may have created the login and stopped before saving the resident.
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: r.email }));
    const attr = (n: string) => u.UserAttributes?.find((a) => a.Name === n)?.Value;
    const id = attr("custom:residentId");
    if (attr("custom:buildingId") !== buildingId || !id || known.has(id) || u.UserStatus === "CONFIRMED") return null;
    await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: USER_POOL_ID, Username: r.email, GroupName: GROUP_RESIDENTS }));
    return { id, sub: attr("sub") || r.email };
  }
}

export async function importUnits(input: ImportUnitsInput) {
  validate(input);
  const { buildingId } = input;
  const b = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.meta } }));
  if (!b.Item) throw new NotFoundError("Building", buildingId);

  const [towerItems, unitItems, residents] = await Promise.all([
    itemsUnder<TowerItem>(buildingId, "TWR#"),
    itemsUnder<UnitItem>(buildingId, "UNIT#"),
    listBuildingResidents(buildingId),
  ]);
  const towers = new Map(towerItems.map((t) => [towerKey(t.name), t]));
  const units = new Map(unitItems.map((u) => [`${u.towerId}|${unitKey(u.number)}`, u]));
  const people = new Map(residents.map((r) => [`${r.unitId}|${r.nameNormalized}`, r]));
  const emails = new Set(residents.map((r) => (r.email || "").toLowerCase()).filter(Boolean));
  const residentIds = new Set(residents.map((r) => r.id));

  const out = { towers: 0, units: 0, residents: 0, accounts: 0, owed: 0, inFavor: 0, warnings: [] as { unit: string; message: string }[] };

  if (input.defaultFee) {
    const at = now();
    await docClient
      .send(
        new PutCommand({
          TableName: TABLE_NAME,
          ConditionExpression: "attribute_not_exists(PK)",
          Item: {
            PK: PK.building(buildingId), SK: SK.financeConfig, entityType: "FINANCE_CONFIG", buildingId,
            monthlyFee: round2(input.defaultFee), gracePeriodDays: 10, lateFeePercent: 5, createdAt: at, updatedAt: at,
          },
        }),
      )
      .catch((e) => { if (!isConditionFailure(e)) throw e; });
  }

  const accounts: { unit: UnitItem; label: string; fullName: string; phone?: string; email?: string }[] = [];
  for (const row of input.units) {
    const towerName = clean(row.tower, 60);
    const number = clean(row.number, 30);
    const label = `${towerName} ${number}`;
    let tower = towers.get(towerKey(towerName));
    if (!tower) {
      const id = generateId();
      tower = { PK: PK.building(buildingId), SK: SK.tower(id), entityType: "TOWER", id, buildingId, name: towerName, createdAt: now() };
      await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: tower }));
      towers.set(towerKey(towerName), tower);
      out.towers++;
    }
    const uk = `${tower.id}|${unitKey(number)}`;
    let unit = units.get(uk);
    const fee = row.monthlyFee === null || row.monthlyFee === undefined ? undefined : round2(row.monthlyFee);
    if (!unit) {
      const id = generateId();
      unit = {
        PK: PK.building(buildingId), SK: SK.unit(id), ...GSI1.unitByTower(tower.id, id), entityType: "UNIT",
        id, buildingId, towerId: tower.id, number, towerName: tower.name, monthlyFee: fee, createdAt: now(),
      };
      await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: unit }));
      units.set(uk, unit);
      out.units++;
    } else if (fee !== undefined && unit.monthlyFee !== fee) {
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.unit(unit.id) },
          UpdateExpression: "SET monthlyFee = :f", ExpressionAttributeValues: { ":f": fee },
        }),
      );
      unit.monthlyFee = fee;
    }

    const names = (row.residents || []).map((r) => ({ ...r, fullName: clean(r.fullName, 80) })).filter((r) => r.fullName.length >= 3);
    const balance = round2(row.balance || 0);
    if (balance !== 0) {
      const holder = names[0]?.fullName || residents.find((r) => r.unitId === unit!.id)?.fullName || "";
      if (await setOpeningBalance(buildingId, unit, holder, balance, input.balanceDate)) {
        if (balance > 0) out.owed += balance; else out.inFavor -= balance;
      } else {
        out.warnings.push({ unit: label, message: "Ya tenía saldo inicial; no se volvió a cargar." });
      }
    }

    for (const r of names) {
      const key = `${unit.id}|${normalizeName(r.fullName)}`;
      if (people.has(key)) continue;
      people.set(key, {} as ResidentItem);
      const phone = clean(r.phone, 20) || undefined;
      let email = clean(r.email, 120).toLowerCase() || undefined;
      if (email && !EMAIL.test(email)) {
        out.warnings.push({ unit: label, message: `${r.fullName}: el correo no es válido; quedó sin cuenta.` });
        email = undefined;
      } else if (email && emails.has(email)) {
        out.warnings.push({ unit: label, message: `${r.fullName}: su correo ya lo usa otro residente; quedó sin cuenta.` });
        email = undefined;
      }
      if (email) emails.add(email);
      accounts.push({ unit, label, fullName: r.fullName, phone, email });
    }
  }

  // Residents: a few at a time (each login takes two calls to Cognito).
  const save = async (a: (typeof accounts)[number]) => {
    let id = generateId();
    let sub: string | undefined;
    let email = a.email;
    if (email && USER_POOL_ID) {
      const acc = await silentAccount(buildingId, { id, fullName: a.fullName, email, phone: a.phone }, residentIds);
      if (acc) { id = acc.id; sub = acc.sub; out.accounts++; }
      else {
        // Without the email on file: re-sending an invitation must never reach someone else's login.
        out.warnings.push({ unit: a.label, message: `${a.fullName}: su correo ya tiene cuenta en UrbantIA; quedó sin cuenta aquí.` });
        email = undefined;
      }
    }
    const item: ResidentItem = {
      PK: PK.building(buildingId), SK: SK.resident(id), ...GSI1.residentProfile(id), entityType: "RESIDENT",
      id, buildingId, towerId: a.unit.towerId, unitId: a.unit.id, fullName: a.fullName, nameNormalized: normalizeName(a.fullName),
      phone: a.phone, email, cognitoUserId: sub, towerName: a.unit.towerName, unitNumber: a.unit.number,
      ...(sub ? { invitePending: true } : {}), createdAt: now(),
    };
    await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
    out.residents++;
  };
  for (let i = 0; i < accounts.length; i += 5) await Promise.all(accounts.slice(i, i + 5).map(save));

  out.owed = round2(out.owed);
  out.inFavor = round2(out.inFavor);
  console.log(JSON.stringify({ event: "units_imported", buildingId, ...out, warnings: out.warnings.length }));
  return out;
}

/** Sends up to `limit` invitations to accounts created by the import. */
export async function sendPendingInvitations(buildingId: string, limit = 25) {
  const pending = (await listBuildingResidents(buildingId)).filter((r) => r.invitePending && r.email);
  const batch = pending.slice(0, Math.min(25, Math.max(1, limit)));
  let sent = 0, failed = 0, limitReached = false;
  for (let i = 0; i < batch.length && !limitReached; i += 5) {
    await Promise.all(
      batch.slice(i, i + 5).map(async (r) => {
        try {
          await inviteResident(r);
          sent++;
        } catch (e: any) {
          if (e?.name === "LimitExceededException" || e?.name === "TooManyRequestsException") limitReached = true;
          else { failed++; console.error("[import] invitation failed", r.id, e?.name, e?.message); }
        }
      }),
    );
  }
  return { sent, failed, pending: pending.length - sent, limitReached };
}
