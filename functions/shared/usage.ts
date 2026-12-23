/**
 * Monthly usage counters per building, for the UrbantIA console.
 *
 *   PK BLDG#<buildingId>   SK USAGE#<YYYY-MM>   (Mexico City month)
 *
 * One atomic ADD per event. Tracking never breaks the request that triggered
 * it: a failed counter update is logged and ignored.
 */
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "./dynamo-client.js";
import { TABLE_NAME, PK } from "./constants.js";

export const USAGE_KEYS = [
  "packages", // packages registered at the booth
  "ocrReads", // label photos read (Rekognition DetectText)
  "visits", // visitor check-ins
  "passes", // visit passes created
  "reservations", // amenity reservations
  "reports", // resident reports
  "announcements", // announcements published
  "pushSent", // push notifications delivered to Expo
  "pushFailed", // push notifications Expo refused or that failed
  "aiQuestions", // assistant questions (resident + admin)
  "aiCalls", // model calls behind those questions
  "aiInputTokens",
  "aiOutputTokens",
  "aiCacheReadTokens",
  "errors", // server errors (see errlog.ts)
  "clientErrors", // errors reported by the app or the panel
] as const;
export type UsageKey = (typeof USAGE_KEYS)[number];
export type Usage = Record<UsageKey, number>;

export const SK_USAGE = (month: string) => `USAGE#${month}`;
export const USAGE_PREFIX = "USAGE#";

/** YYYY-MM in Mexico City (UTC-6, no daylight saving since 2022). */
export function monthKey(d: Date = new Date()): string {
  return new Date(d.getTime() - 6 * 3600_000).toISOString().slice(0, 7);
}

export function emptyUsage(): Usage {
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, 0])) as Usage;
}

export function usageOf(item: Record<string, unknown> | undefined | null): Usage {
  const u = emptyUsage();
  for (const k of USAGE_KEYS) {
    const v = Number(item?.[k]);
    if (Number.isFinite(v)) u[k] = v;
  }
  return u;
}

export async function track(buildingId: string | undefined | null, counts: Partial<Usage>): Promise<void> {
  if (!buildingId || !TABLE_NAME) return;
  const entries = Object.entries(counts).filter(
    ([k, v]) => (USAGE_KEYS as readonly string[]).includes(k) && typeof v === "number" && v > 0,
  );
  if (!entries.length) return;
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ":et": "USAGE", ":b": buildingId };
  const adds = entries.map(([k, v], i) => {
    names[`#k${i}`] = k;
    values[`:v${i}`] = v;
    return `#k${i} :v${i}`;
  });
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: PK.building(buildingId), SK: SK_USAGE(monthKey()) },
        UpdateExpression: `ADD ${adds.join(", ")} SET entityType = :et, buildingId = :b`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (e) {
    console.error("[usage] track failed", buildingId, JSON.stringify(counts), e);
  }
}
