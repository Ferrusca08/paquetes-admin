/**
 * UrbantIA — processLabel Lambda Handler
 *
 * Processes a package label photo using Amazon Rekognition (DetectText) and
 * extracts the five fields of the register screen (see label-parser.ts):
 * Torre, Departamento, Número de guía, Destinatario (as printed) and Paquetería.
 *
 * Rekognition is used instead of Textract because Textract is not enabled on
 * this account. DetectText reads text lines from the label image just as well
 * for this use case.
 *
 * The photo must already be uploaded to the UrbantIA S3 bucket
 * (via the getUploadUrl → presigned PUT flow).
 */
import {
  RekognitionClient,
  DetectTextCommand,
  type TextDetection,
} from "@aws-sdk/client-rekognition";
import { S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { BUCKET_NAME, TABLE_NAME, PK } from "../shared/constants.js";
import { docClient } from "../shared/dynamo-client.js";
import { parseLabel } from "./label-parser.js";
import { extractIdName } from "./id-parser.js";
import type { AppSyncResolverEvent } from "../shared/types.js";
import { ValidationError } from "../shared/errors.js";
import { requireStaffOf, requireModuleOf } from "../shared/authz.js";

import { withErrorLog, logError } from "../shared/errlog.js";
const rekognition = new RekognitionClient({});
const s3 = new S3Client({});

// ─── Handler ─────────────────────────────────────────────────────────────────

const run = async (
  event: AppSyncResolverEvent<{ input: { s3Key: string; docType?: string } }>,
) => {
  const { s3Key, docType } = event.arguments.input;

  if (!s3Key) {
    throw new ValidationError("s3Key is required");
  }
  // Only booth photos (label/<buildingId>/… or id/<buildingId>/…), and only by
  // staff of that building: never another building's photo or any other file.
  const [kind, keyBuilding] = s3Key.split("/");
  if (!["label", "id"].includes(kind) || !keyBuilding || s3Key.includes("..")) {
    throw new ValidationError("Foto no válida.");
  }
  await requireStaffOf(event, keyBuilding);
  await requireModuleOf(event, keyBuilding, kind === "id" ? "VISITS" : "PACKAGES");

  // ── Call Rekognition DetectText ────────────────────────────────────────────
  let result;
  try {
    result = await rekognition.send(
      new DetectTextCommand({
        Image: {
          S3Object: {
            Bucket: BUCKET_NAME,
            Name: s3Key,
          },
        },
      }),
    );
  } catch (e: any) {
    const code = e?.name || e?.Code;
    if (code === "InvalidImageFormatException" || code === "ImageTooLargeException" || code === "InvalidS3ObjectException") {
      // The photo didn't reach S3 intact (e.g. an empty/failed upload).
      await logError({ buildingId: keyBuilding, source: "server", where: "process-label.processLabel", code, message: "La foto de la guía no llegó completa", detail: s3Key });
      throw new ValidationError("La foto no se subió completa. Tómala de nuevo.");
    }
    throw e;
  }

  const detections: TextDetection[] = result.TextDetections ?? [];

  // ── Extract raw text lines ─────────────────────────────────────────────────
  const lineDetections = detections.filter((d) => d.Type === "LINE" && d.DetectedText);


  // Average confidence across detected lines (Rekognition reports 0–100)
  const avgConfidence =
    lineDetections.length > 0
      ? lineDetections.reduce((sum, d) => sum + (d.Confidence ?? 0), 0) /
        lineDetections.length /
        100
      : 0;

  // ── Visitor ID card: extract only the name, then discard the image ─────────
  if (docType === "id") {
    const { suggestedName, nameCandidates } = await extractIdName(detections);
    // Privacy: the ID photo is used for OCR only and must not be retained.
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: s3Key }));
    } catch {
      // Best-effort deletion; a bucket lifecycle rule on id/ is the safety net.
    }
    return {
      suggestedName,
      suggestedTowerName: null,
      suggestedUnitNumber: null,
      suggestedTrackingNumber: null,
      suggestedCarrier: null,
      nameCandidates,
      rawText: null, // don't echo raw ID text back to the client
      confidence: Math.round(avgConfidence * 100) / 100,
    };
  }

  // ── Package label: Torre · Departamento · Guía · Destinatario · Paquetería ──
  // Real tower names of this building (s3Key = label/<buildingId>/<uuid>.jpg)
  // let "Torre Dubln, Depto 1003" map to the right tower.
  const buildingId = s3Key.split("/")[1];
  let towerNames: string[] = [];
  if (buildingId) {
    try {
      const towers = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "TWR#" },
          ProjectionExpression: "#n",
          ExpressionAttributeNames: { "#n": "name" },
        }),
      );
      towerNames = ((towers.Items as { name?: string }[]) || []).map((t) => t.name!).filter(Boolean);
    } catch {
      // Parsing still works with the generic "Torre X / Depto N" rules.
    }
  }

  const parsed = parseLabel(detections, towerNames);

  return {
    ...parsed,
    nameCandidates: [], // ID-only field
    confidence: Math.round(avgConfidence * 100) / 100,
  };
};

export const handler = withErrorLog("process-label", run, { processLabel: "ocrReads" });
