/**
 * UrbantIA — registerPackage Lambda Handler
 *
 * Called by AppSync when a guard registers a new package.
 * 1. Looks up the resident to get denormalized fields
 * 2. Generates a 6-digit pickup code
 * 3. Writes the Package item to DynamoDB (with GSI keys)
 * 4. Returns the full Package object for AppSync
 */
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";

const sns = new SNSClient({});
import {
  TABLE_NAME,
  PK,
  SK,
  GSI1,
  GSI2,
  GSI3,
  PACKAGE_TTL_DAYS,
} from "../shared/constants.js";
import type {
  AppSyncResolverEvent,
  RegisterPackageInput,
  PackageItem,
  ResidentItem,
} from "../shared/types.js";
import { PackageStatus } from "../shared/types.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { actorName, generatePickupCode, generateId, now, ttlEpoch } from "../shared/utils.js";
import { requireStaff } from "../shared/accounts.js";
import { requireModuleOf } from "../shared/authz.js";

import { withErrorLog } from "../shared/errlog.js";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OFFLINE_AGE_MS = 7 * 24 * 3600 * 1000;

/** The arrival time captured offline, if sane (not future, not older than 7 days). */
function arrivalTime(receivedAt?: string): string | null {
  if (!receivedAt) return null;
  const t = Date.parse(receivedAt);
  if (Number.isNaN(t)) return null;
  const nowMs = Date.now();
  if (t > nowMs + 5 * 60_000 || nowMs - t > MAX_OFFLINE_AGE_MS) return null;
  return new Date(t).toISOString();
}

// Package description picked by the guard on the register screen.
const PACKAGE_TYPES = new Set(["CAJA", "SOBRE", "BOLSA", "OTRO"]);

const run = async (
  event: AppSyncResolverEvent<{ input: RegisterPackageInput }>,
) => {
  const { input } = event.arguments;
  const cognitoUserId = event.identity.sub;

  await requireStaff(event, input.buildingId);
  await requireModuleOf(event, input.buildingId, "PACKAGES");

  // ─── Validate Input ──────────────────────────────────────────────────
  if (!input.buildingId || !input.residentId || !input.unitId || !input.towerId) {
    throw new ValidationError("buildingId, towerId, unitId and residentId are required");
  }

  // ─── Look up Resident for denormalized fields ────────────────────────
  const residentResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: PK.building(input.buildingId),
        SK: SK.resident(input.residentId),
      },
    }),
  );

  const resident = residentResult.Item as ResidentItem | undefined;
  if (!resident) {
    throw new NotFoundError("Resident", input.residentId);
  }

  // ─── Build the Package item ──────────────────────────────────────────
  // Offline sync sends its own id: retrying the same registration is a no-op.
  const keyed = !!input.clientId; // idempotency key, also sent online
  const offline = !!input.receivedAt;
  if (keyed && !UUID.test(input.clientId!)) throw new ValidationError("clientId inválido");
  const packageId = input.clientId || generateId();
  const createdAt = (offline && arrivalTime(input.receivedAt)) || now();
  const pickupCode = generatePickupCode();

  const gsi1Keys = GSI1.residentPackage(input.residentId, createdAt);
  const gsi2Keys = GSI2.packageByStatus(input.buildingId, PackageStatus.RECIBIDO, createdAt);
  const gsi3Keys = GSI3.pickupCode(pickupCode);

  const item: PackageItem = {
    PK: PK.building(input.buildingId),
    SK: SK.package(packageId),
    ...gsi1Keys,
    ...gsi2Keys,
    ...gsi3Keys,
    entityType: "PACKAGE",
    id: packageId,
    buildingId: input.buildingId,
    towerId: input.towerId,
    unitId: input.unitId,
    residentId: input.residentId,
    residentName: resident.fullName,
    // Actual addressee on the label; falls back to the titular resident's name.
    recipientName: input.recipientName?.trim() || resident.fullName,
    packageType: PACKAGE_TYPES.has((input.packageType ?? "").toUpperCase())
      ? input.packageType!.toUpperCase()
      : undefined,
    packageDescription:
      (input.packageType ?? "").toUpperCase() === "OTRO" && input.packageDescription?.trim()
        ? input.packageDescription.trim().slice(0, 60)
        : undefined,
    towerName: resident.towerName,
    unitNumber: resident.unitNumber,
    status: PackageStatus.RECIBIDO,
    carrier: input.carrier,
    trackingNumber: input.trackingNumber,
    labelPhotoKey: input.labelPhotoKey,
    pickupCode,
    registeredBy: cognitoUserId,
    receivedByName: input.receivedByName?.trim() || actorName(event),
    ...(offline ? { registeredOffline: true } : {}),
    createdAt,
    updatedAt: createdAt,
    ttl: ttlEpoch(PACKAGE_TTL_DAYS),
  };

  // ─── Write to DynamoDB ───────────────────────────────────────────────
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  } catch (e: any) {
    if (keyed && e?.name === "ConditionalCheckFailedException") {
      // Already synced on an earlier attempt → return it, don't notify again.
      const prev = (
        await docClient.send(
          new GetCommand({ TableName: TABLE_NAME, Key: { PK: item.PK, SK: item.SK } }),
        )
      ).Item as PackageItem | undefined;
      if (prev && prev.buildingId === input.buildingId && prev.registeredBy === cognitoUserId) {
        return { ...toOutput(prev), residentReachable: !!resident.pushToken };
      }
    }
    throw e;
  }

  // ─── Publish notification event to SNS (fire-and-forget) ─────────────
  if (process.env.NOTIFICATION_TOPIC_ARN) {
    try {
      await sns.send(
        new PublishCommand({
          TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
          Message: JSON.stringify({
            type: "PACKAGE_REGISTERED",
            packageId,
            buildingId: input.buildingId,
            residentId: input.residentId,
            residentName: resident.fullName,
            towerName: resident.towerName,
            unitNumber: resident.unitNumber,
            pickupCode,
            carrier: input.carrier,
            createdAt,
          }),
          Subject: "UrbantIA:PACKAGE_REGISTERED",
        }),
      );
    } catch (err) {
      // Don't fail package registration if notification fails
      console.error("[register-package] SNS publish failed:", err);
    }
  }

  return { ...toOutput(item), residentReachable: !!resident.pushToken };
};

// The pickup code is the resident's proof: never send it to the guard's device.
function toOutput(item: PackageItem) {
  return {
    id: item.id,
    buildingId: item.buildingId,
    towerId: item.towerId,
    unitId: item.unitId,
    residentId: item.residentId,
    residentName: item.residentName,
    recipientName: item.recipientName,
    packageType: item.packageType,
    packageDescription: item.packageDescription,
    towerName: item.towerName,
    unitNumber: item.unitNumber,
    status: item.status,
    carrier: item.carrier,
    trackingNumber: item.trackingNumber,
    labelPhotoKey: item.labelPhotoKey,
    pickupCode: "••••••",
    registeredBy: item.registeredBy,
    receivedByName: item.receivedByName,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.ttl ? new Date(item.ttl * 1000).toISOString() : null,
  };
}

export const handler = withErrorLog("register-package", run, { registerPackage: "packages" });
