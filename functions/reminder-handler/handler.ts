/**
 * UrbantIA — reminder-handler Lambda
 *
 * Triggered daily by EventBridge. Escalates packages still waiting to be
 * picked up (see shared/forgotten.ts):
 *
 *   day 3+   push reminder to the resident, every REMIND_EVERY_DAYS days
 *   day 15+  the package appears in the admin panel / guard home as "más de
 *            15 días en caseta"; the resident keeps getting reminders
 *
 * Each package records reminderCount / lastReminderAt / escalationStage so a
 * resident is never nagged daily and the panel can show what was done.
 *
 * NOTE (scale): uses a table Scan with a filter — fine for a once-a-day batch at
 * MVP volume. For large buildings, switch to per-building GSI2 queries
 * (BLDG#<id>#ST#RECIBIDO) driven by a buildings list.
 */
import { ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PACKAGE_TTL_DAYS } from "../shared/constants.js";
import type { PackageItem } from "../shared/types.js";
import { PackageStatus } from "../shared/types.js";
import { FIRST_REMINDER_DAYS, daysWaiting, forgottenStage, reminderDue } from "../shared/forgotten.js";

import { ttlEpoch } from "../shared/utils.js";
import { buildingStatus } from "../shared/modules.js";

const sns = new SNSClient({});

export const handler = async (): Promise<void> => {
  const topicArn = process.env.NOTIFICATION_TOPIC_ARN;
  const now = Date.now();
  const threshold = new Date(now - FIRST_REMINDER_DAYS * 86400_000).toISOString();
  const pending: PackageItem[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const res = await docClient.send(
      new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression:
          "entityType = :pkg AND #st IN (:recibido, :notificado) AND createdAt < :threshold",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":pkg": "PACKAGE",
          ":recibido": PackageStatus.RECIBIDO,
          ":notificado": PackageStatus.NOTIFICADO,
          ":threshold": threshold,
        },
        ExclusiveStartKey: lastKey,
      }),
    );
    pending.push(...((res.Items as PackageItem[]) ?? []));
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);

  let reminded = 0;
  let escalated = 0;
  for (const pkg of pending) {
    // A package still in the booth must never expire from the table.
    if ((pkg.ttl ?? Infinity) < Math.floor(now / 1000) + 30 * 86400) {
      await docClient
        .send(
          new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { PK: pkg.PK, SK: pkg.SK },
            UpdateExpression: "SET #ttl = :ttl",
            ConditionExpression: "attribute_exists(PK)",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: { ":ttl": ttlEpoch(PACKAGE_TTL_DAYS) },
          }),
        )
        .catch((err) => console.error(`[reminder] could not extend ${pkg.id}:`, err));
    }
    // Suspended buildings get no reminders until UrbantIA reactivates them.
    if ((await buildingStatus(pkg.buildingId)) === "SUSPENDED") continue;
    const days = daysWaiting(pkg.createdAt, now);
    const stage = forgottenStage(days);
    const due = reminderDue(days, pkg.lastReminderAt, now);
    const stageChanged = stage !== (pkg.escalationStage ?? "NINGUNO");
    // Reaching 15 days always notifies.
    const notify = due || (stageChanged && stage !== "RECORDATORIO");
    if (!notify && !stageChanged) continue;

    if (notify && topicArn) {
      try {
        await sns.send(
          new PublishCommand({
            TopicArn: topicArn,
            Subject: "UrbantIA:PACKAGE_REMINDER",
            Message: JSON.stringify({
              type: "PACKAGE_REMINDER",
              buildingId: pkg.buildingId,
              residentId: pkg.residentId,
              packageId: pkg.id,
              carrier: pkg.carrier,
              towerName: pkg.towerName,
              unitNumber: pkg.unitNumber,
              daysWaiting: days,
              stage,
            }),
          }),
        );
        reminded++;
      } catch (err) {
        console.error(`[reminder] publish failed for package ${pkg.id}:`, err);
        continue; // retry tomorrow
      }
    }

    try {
      const ts = new Date(now).toISOString();
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: pkg.PK, SK: pkg.SK },
          UpdateExpression: [
            "SET escalationStage = :stage",
            stageChanged ? "escalatedAt = :ts" : "",
            notify ? "lastReminderAt = :ts, reminderCount = if_not_exists(reminderCount, :zero) + :one" : "",
          ].filter(Boolean).join(", "),
          // Picked up meanwhile → leave it alone.
          ConditionExpression: "#st IN (:recibido, :notificado)",
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: {
            ":stage": stage,
            ":recibido": PackageStatus.RECIBIDO,
            ":notificado": PackageStatus.NOTIFICADO,
            ...(stageChanged || notify ? { ":ts": ts } : {}),
            ...(notify ? { ":zero": 0, ":one": 1 } : {}),
          },
        }),
      );
      if (stageChanged) escalated++;
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        console.error(`[reminder] update failed for package ${pkg.id}:`, err);
      }
    }
  }

  console.log(`[reminder] ${pending.length} pending > ${FIRST_REMINDER_DAYS}d · ${reminded} reminded · ${escalated} escalated`);
};
