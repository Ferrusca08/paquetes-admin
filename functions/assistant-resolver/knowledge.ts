/**
 * What the assistant knows about a building: its FAQ (written by the
 * administration) and the text of the documents the administration uploaded
 * (reglamento, manuales, actas). The whole corpus goes into the prompt, cached
 * by the model; no vector store. A building's documents are small (tens of
 * pages), and reading them whole answers better than searching fragments.
 *
 * PDF text is extracted once and kept next to the file in S3
 * (doctext/<buildingId>/<documentId>.txt).
 */
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, BUCKET_NAME, PK, SK } from "../shared/constants.js";
import type { DocumentItem } from "../shared/types.js";

const s3 = new S3Client({});

export const FAQ_SK = "ASSISTFAQ";
/** ~100k tokens. Larger corpora would need retrieval instead of the whole text. */
const MAX_CORPUS_CHARS = 400_000;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const TTL_MS = 5 * 60_000;

export interface Knowledge {
  buildingName: string;
  text: string;
  sources: string[];
  truncated: boolean;
}

const cache = new Map<string, { at: number; sig: string; k: Knowledge }>();

export async function getFaq(buildingId: string): Promise<{ faq: string; updatedAt?: string }> {
  const r = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: FAQ_SK } }),
  );
  return { faq: (r.Item?.faq as string) || "", updatedAt: r.Item?.updatedAt as string | undefined };
}

async function listDocuments(buildingId: string): Promise<DocumentItem[]> {
  const out: DocumentItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "DOC#" },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as DocumentItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function readS3Text(Key: string): Promise<string | null> {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key }));
    return (await r.Body?.transformToString("utf-8")) ?? null;
  } catch (e: any) {
    const code = e?.$metadata?.httpStatusCode;
    if (e?.name === "NoSuchKey" || code === 404 || code === 403) return null;
    throw e;
  }
}

/** Plain text of one document, extracting it the first time. Null when it has no text (images, Word). */
async function documentText(doc: DocumentItem): Promise<string | null> {
  if (!doc.s3Key.toLowerCase().endsWith(".pdf")) return null;
  const textKey = `doctext/${doc.buildingId}/${doc.id}.txt`;
  const cached = await readS3Text(textKey);
  if (cached !== null) return cached;

  let bytes: Uint8Array;
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: doc.s3Key }));
    if ((r.ContentLength || 0) > MAX_PDF_BYTES) return null;
    bytes = await r.Body!.transformToByteArray();
  } catch {
    return null; // upload never finished
  }
  let text = "";
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(bytes);
    const res = await extractText(pdf, { mergePages: true });
    text = (Array.isArray(res.text) ? res.text.join("\n") : res.text).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  } catch (e: any) {
    console.warn(JSON.stringify({ metric: "assistant_pdf_error", documentId: doc.id, error: String(e?.message || e) }));
    text = "";
  }
  // Remember the result (even empty, e.g. a scanned PDF) so it isn't retried every question.
  await s3.send(
    new PutObjectCommand({ Bucket: BUCKET_NAME, Key: textKey, Body: text, ContentType: "text/plain; charset=utf-8" }),
  );
  return text || null;
}

export async function loadKnowledge(buildingId: string): Promise<Knowledge> {
  const [b, faq, docs] = await Promise.all([
    docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: PK.building(buildingId), SK: SK.meta } })),
    getFaq(buildingId),
    listDocuments(buildingId),
  ]);
  const sig = `${faq.updatedAt || ""}|${docs.map((d) => d.id).join(",")}`;
  const hit = cache.get(buildingId);
  if (hit && hit.sig === sig && Date.now() - hit.at < TTL_MS) return hit.k;

  const buildingName = (b.Item?.name as string) || "el condominio";
  const parts: string[] = [];
  const sources: string[] = [];
  if (faq.faq.trim()) {
    parts.push(`### Preguntas frecuentes de la administración\n${faq.faq.trim()}`);
    sources.push("Preguntas frecuentes");
  }
  const texts = await Promise.all(docs.map((d) => documentText(d).then((t) => ({ d, t }))));
  for (const { d, t } of texts) {
    if (!t) continue;
    parts.push(`### Documento: ${d.title}\n${t}`);
    sources.push(d.title);
  }
  let text = parts.join("\n\n");
  const truncated = text.length > MAX_CORPUS_CHARS;
  if (truncated) text = text.slice(0, MAX_CORPUS_CHARS);

  const k = { buildingName, text, sources, truncated };
  cache.set(buildingId, { at: Date.now(), sig, k });
  return k;
}
