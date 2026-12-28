/**
 * UrbantIA — confirmPickup Lambda Handler
 *
 * Called by AppSync when a guard confirms package pickup.
 * 1. Loads the package from DynamoDB
 * 2. Validates the proof of pickup:
 *    - CODE: the pickup code the resident received in the app, or
 *    - SIGNATURE: units with NO active app account (e.g. elderly residents
 *      without the app) — the person signs on the guard's screen.
 *    - SIGNATURE_NO_CODE: the unit has the app but whoever picks up has no
 *      code (relative, forgot the phone). Signature + photo of their ID are
 *      mandatory and the app owner is notified right away.
 *    - SHARED: someone else showed the pickup slip (link/QR) the resident
 *      shared from the app; the guard scanned it. Works like the code.
 *    The server re-checks the account status so the code can't be skipped silently.
 * 3. Updates the package status to ENTREGADO
 * 4. Removes old GSI2/GSI3 keys, sets new GSI2 key
 */
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK, GSI2, BUCKET_NAME } from "../shared/constants.js";
import type { PackageShareItem } from "../shared/types.js";
import { requireStaff, unitHasActiveAccount } from "../shared/accounts.js";
import { requireModuleOf } from "../shared/authz.js";
import type {
  AppSyncResolverEvent,
  ConfirmPickupInput,
  PackageItem,
} from "../shared/types.js";
import { PackageStatus } from "../shared/types.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { actorName, now } from "../shared/utils.js";

import { withErrorLog } from "../shared/errlog.js";
const s3 = new S3Client({});
const sns = new SNSClient({});

// Signature = SVG path data only (M/L/Q commands + numbers). Anything else is
// rejected, and the SVG document itself is built here, so no markup or script
// from the client ever reaches S3.
const PATH_DATA = /^[MLQmlq0-9.,\s-]+$/;
const MAX_SIGNATURE = 60_000;

/** Offline handover time: between the package's arrival and now. */
function saneTime(iso: string | undefined, notBefore: string): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t) || t > Date.now() + 5 * 60_000 || t < Date.parse(notBefore)) return null;
  return new Date(t).toISOString();
}

function signatureDocument(pathData: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 240" width="600" height="240">` +
    `<rect width="600" height="240" fill="#ffffff"/>` +
    `<path d="${pathData}" fill="none" stroke="#111827" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`
  );
}

const run = async (
  event: AppSyncResolverEvent<{ input: ConfirmPickupInput }>,
) => {
  const { input } = event.arguments;
  const cognitoUserId = event.identity.sub;
  await requireStaff(event, input.buildingId);
  await requireModuleOf(event, input.buildingId, "PACKAGES");

  // ─── Load Package ────────────────────────────────────────────────────
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: PK.building(input.buildingId),
        SK: SK.package(input.packageId),
      },
    }),
  );

  const pkg = result.Item as PackageItem | undefined;
  if (!pkg) {
    throw new NotFoundError("Package", input.packageId);
  }

  // ─── Validate Status ─────────────────────────────────────────────────
  if (pkg.status === PackageStatus.ENTREGADO) {
    // Offline sync retry of a delivery this same guard already synced → no-op.
    if (input.offline && pkg.deliveredBy === cognitoUserId) return output(pkg as any);
    throw new ValidationError("Este paquete ya fue entregado.");
  }
  if (pkg.status === PackageStatus.DEVUELTO) {
    throw new ValidationError("Este paquete ya no está en caseta.");
  }

  // ─── Validate proof of pickup ────────────────────────────────────────
  let deliveryMethod: "CODE" | "SHARED" | "SIGNATURE" | "SIGNATURE_NO_CODE" | "OFFLINE_SIGNATURE";
  let signatureKey: string | undefined;
  let pickedUpByName = input.pickedUpByName?.trim().slice(0, 120) || undefined;

  if (input.offline) {
    // Handed over without connection: the guard couldn't check the code or the
    // account status, so a signature is always required and the delivery is
    // flagged (OFFLINE_SIGNATURE) for the admin.
    const sig = (input.signatureSvg || "").trim();
    if (!sig || sig.length > MAX_SIGNATURE || !PATH_DATA.test(sig) || !/[Ll]/.test(sig)) {
      throw new ValidationError("Firma inválida.");
    }
    if (!pickedUpByName) throw new ValidationError("Falta el nombre de quien recoge.");
    signatureKey = `signature/${input.buildingId}/${input.packageId}.svg`;
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: signatureKey,
        Body: signatureDocument(sig),
        ContentType: "image/svg+xml",
      }),
    );
    deliveryMethod = "OFFLINE_SIGNATURE";
  } else if (input.shareToken) {
    const token = input.shareToken.trim();
    const share = (
      await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.packageShare(token), SK: SK.meta } }))
    ).Item as PackageShareItem | undefined;
    if (!share || share.packageId !== pkg.id || share.buildingId !== pkg.buildingId || pkg.shareToken !== token) {
      throw new ValidationError("Esta ficha ya no es válida. Pide al residente que la comparta de nuevo.");
    }
    pickedUpByName = pickedUpByName || share.pickerName?.slice(0, 120) || undefined;
    deliveryMethod = "SHARED";
  } else if (input.pickupCode) {
    if (pkg.pickupCode !== input.pickupCode.trim()) {
      throw new ValidationError("Código incorrecto. Pide al residente que lo revise en su app.");
    }
    deliveryMethod = "CODE";
  } else {
    const sig = (input.signatureSvg || "").trim();
    if (!sig) throw new ValidationError("Falta el código de retiro o la firma.");
    if (sig.length > MAX_SIGNATURE || !PATH_DATA.test(sig) || !/[Ll]/.test(sig)) {
      throw new ValidationError("Firma inválida. Pide que firme de nuevo.");
    }
    if (!pickedUpByName) throw new ValidationError("Escribe el nombre de quien recoge.");
    const active = await unitHasActiveAccount(input.buildingId, pkg.unitId);
    if (active && !input.noCode) {
      throw new ValidationError(
        "Este departamento tiene la app activa: pide el código de retiro.",
      );
    }
    if (active && !validEvidenceKey(input.evidencePhotoKey, input.buildingId)) {
      throw new ValidationError("Sin código: toma foto de la identificación de quien recoge.");
    }
    signatureKey = `signature/${input.buildingId}/${input.packageId}.svg`;
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: signatureKey,
        Body: signatureDocument(sig),
        ContentType: "image/svg+xml",
      }),
    );
    deliveryMethod = active ? "SIGNATURE_NO_CODE" : "SIGNATURE";
  }

  // ─── Update Package ──────────────────────────────────────────────────
  const deliveredAt = (input.offline && saneTime(input.deliveredAt, pkg.createdAt)) || now();
  const newGsi2Keys = GSI2.packageByStatus(
    input.buildingId,
    PackageStatus.ENTREGADO,
    pkg.createdAt,
  );

  const updateResult = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: PK.building(input.buildingId),
        SK: SK.package(input.packageId),
      },
      UpdateExpression: `
        SET #status = :status,
            deliveredBy = :deliveredBy,
            deliveredByName = :deliveredByName,
            deliveredAt = :deliveredAt,
            deliveryMethod = :method,
            updatedAt = :updatedAt,
            gsi2pk = :gsi2pk,
            gsi2sk = :gsi2sk${pickedUpByName ? ", pickedUpByName = :pickedBy" : ""}${signatureKey ? ", signatureKey = :sigKey" : ""}
        REMOVE gsi3pk
      `,
      ExpressionAttributeNames: {
        "#status": "status",
      },
      ExpressionAttributeValues: {
        ":status": PackageStatus.ENTREGADO,
        ":deliveredBy": cognitoUserId,
        ":deliveredByName": actorName(event),
        ":deliveredAt": deliveredAt,
        ":updatedAt": deliveredAt,
        ":method": deliveryMethod,
        ...(pickedUpByName ? { ":pickedBy": pickedUpByName } : {}),
        ...(signatureKey ? { ":sigKey": signatureKey } : {}),
        ":gsi2pk": newGsi2Keys.gsi2pk,
        ":gsi2sk": newGsi2Keys.gsi2sk,
        // Guards against a race that double-delivers a package. The evidence
        // photo, if any, is written in the separate update below.
        ":alreadyDelivered": PackageStatus.ENTREGADO,
      },
      ConditionExpression: "#status <> :alreadyDelivered",
      ReturnValues: "ALL_NEW",
    }),
  );

  // Handle optional evidence photo in a separate update if provided
  if (input.evidencePhotoKey) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: PK.building(input.buildingId),
          SK: SK.package(input.packageId),
        },
        UpdateExpression: "SET evidencePhotoKey = :evidencePhotoKey",
        ExpressionAttributeValues: {
          ":evidencePhotoKey": input.evidencePhotoKey,
        },
      }),
    );
  }

  await notifyDelivered(updateResult.Attributes as PackageItem);
  return output(updateResult.Attributes!, input.evidencePhotoKey);
};

/** Evidence photos are uploaded through get-upload-url under the building's prefix. */
function validEvidenceKey(key: string | undefined, buildingId: string): boolean {
  if (!key || key.includes("..") || key.length > 300) return false;
  const parts = key.split("/");
  return parts.length === 3 && parts[1] === buildingId;
}

/** Tell the resident's app their package left the guardhouse (anti-fraud receipt). */
async function notifyDelivered(p: PackageItem) {
  if (!process.env.NOTIFICATION_TOPIC_ARN) return;
  try {
    await sns.send(
      new PublishCommand({
        TopicArn: process.env.NOTIFICATION_TOPIC_ARN,
        Subject: "UrbantIA:PACKAGE_DELIVERED",
        Message: JSON.stringify({
          type: "PACKAGE_DELIVERED",
          buildingId: p.buildingId,
          residentId: p.residentId,
          packageId: p.id,
          carrier: p.carrier,
          method: p.deliveryMethod,
          pickedUpByName: p.pickedUpByName,
        }),
      }),
    );
  } catch (err) {
    console.error("[confirm-pickup] PACKAGE_DELIVERED publish failed:", err);
  }
}

function output(updated: Record<string, any>, evidencePhotoKey?: string) {
  return {
    id: updated.id,
    buildingId: updated.buildingId,
    towerId: updated.towerId,
    unitId: updated.unitId,
    residentId: updated.residentId,
    residentName: updated.residentName,
    towerName: updated.towerName,
    unitNumber: updated.unitNumber,
    status: updated.status,
    carrier: updated.carrier,
    trackingNumber: updated.trackingNumber,
    labelPhotoKey: updated.labelPhotoKey,
    evidencePhotoKey: evidencePhotoKey ?? updated.evidencePhotoKey,
    // Never echo the code back to the guard's device.
    pickupCode: "••••••",
    registeredBy: updated.registeredBy,
    deliveredBy: updated.deliveredBy,
    deliveredByName: updated.deliveredByName ?? null,
    deliveredAt: updated.deliveredAt,
    deliveryMethod: updated.deliveryMethod,
    pickedUpByName: updated.pickedUpByName,
    signatureKey: updated.signatureKey,
    recipientName: updated.recipientName,
    receivedByName: updated.receivedByName,
    createdAt: updated.createdAt,
    updatedAt: updated.updatedAt,
    expiresAt: updated.expiresAt,
  }
};

export const handler = withErrorLog("confirm-pickup", run);
