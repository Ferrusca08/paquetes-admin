/**
 * Visitor ID (INE, pasaporte, licencia) → visitor's full name.
 *
 * Rekognition gives us the text; the hard part is knowing WHICH text is the name.
 * An INE also prints the address ("MIGUEL HIDALGO", "CIUDAD DE MEXICO"), the
 * state, labels and codes, and a position-only heuristic often grabbed those.
 * Here Claude Haiku (Bedrock) reads the de-skewed lines and picks the name parts.
 * Only TEXT is sent (never the photo), and every word it returns must exist in the
 * OCR text, so it can't invent a name. If Bedrock fails we fall back to layout.
 */
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type { TextDetection } from "@aws-sdk/client-rekognition";
import { norm, rebuildLines } from "./label-parser.js";

const MODEL_ID = process.env.DICTATION_MODEL_ID || "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const bedrock = new AnthropicBedrock({ awsRegion: process.env.AWS_REGION || "us-east-2" });

const NAME_TOOL = {
  name: "visitor_name",
  description: "Devuelve el nombre de la persona titular de la identificación.",
  strict: true,
  input_schema: {
    type: "object" as const,
    properties: {
      nombres: { type: ["string", "null"], description: "Nombre(s) de pila, p. ej. 'MIGUEL ANGEL'" },
      apellidoPaterno: { type: ["string", "null"] },
      apellidoMaterno: { type: ["string", "null"] },
    },
    required: ["nombres", "apellidoPaterno", "apellidoMaterno"],
    additionalProperties: false,
  },
};

const SYSTEM = [
  "Recibes el texto leído por OCR de una identificación mexicana (INE/IFE, pasaporte, licencia de conducir o similar), en orden de lectura, un renglón por línea. Puede tener errores de lectura y texto de fondo.",
  "Tu única tarea: identificar el NOMBRE de la persona titular y llamar a visitor_name.",
  "Cómo es cada documento:",
  "- INE: después de la etiqueta NOMBRE vienen, en renglones separados, APELLIDO PATERNO, APELLIDO MATERNO y NOMBRE(S). Después viene DOMICILIO (calle, número, colonia, código postal, alcaldía o municipio y estado): eso NO es parte del nombre aunque parezca un nombre (p. ej. 'MIGUEL HIDALGO', 'BENITO JUAREZ', 'CUAUHTEMOC' son alcaldías).",
  "- Pasaporte: 'Apellidos / Surname' y 'Nombres / Given names'.",
  "- Licencia: suele decir 'Nombre' seguido del nombre completo.",
  "Nunca uses como nombre: encabezados (INSTITUTO NACIONAL ELECTORAL, MEXICO, CREDENCIAL PARA VOTAR, ESTADOS UNIDOS MEXICANOS), etiquetas (SEXO, FECHA DE NACIMIENTO, CLAVE DE ELECTOR, CURP, SECCION, VIGENCIA, EMISION, AÑO DE REGISTRO, FIRMA), lugares, calles, colonias ni códigos.",
  "Copia las palabras tal como aparecen en el texto (puedes corregir solo errores obvios de una letra). Si no hay un nombre claro, devuelve null en todo. No inventes.",
].join("\n");

const cap = (s: string) => s.toLowerCase().replace(/(?:^|\s|-)\S/g, (c) => c.toUpperCase());

/** Words of `value` that really appear in the OCR text (tolerates 1 typo in long words). */
function keepGrounded(value: string | null | undefined, ocrWords: Set<string>): string {
  if (!value) return "";
  const lev1 = (a: string, b: string) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (a.length > b.length) i++;
      else if (a.length < b.length) j++;
      else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
  };
  return value
    .split(/\s+/)
    .filter((w) => {
      const n = norm(w).replace(/[^A-ZÑ]/g, "");
      if (n.length < 2) return ["DE", "LA", "DEL", "Y"].includes(n);
      if (ocrWords.has(n)) return true;
      return n.length >= 5 && [...ocrWords].some((o) => lev1(o, n));
    })
    .join(" ");
}

// ─── Layout fallback + tap-to-pick candidates ────────────────────────────────

const NOT_NAME =
  /\b(instituto|nacional|electoral|credencial|para votar|nombre|domicilio|clave|elector|curp|fecha|nacimiento|sexo|a[nñ]o|registro|estado|municipio|localidad|seccion|secci[oó]n|emision|emisi[oó]n|vigencia|mexico|m[eé]xico|estados unidos|mexicanos|firma|col|colonia|calle|av|cdmx|ciudad|pasaporte|passport|licencia|conducir|nacionalidad|nationality|mexicana|mexicano)\b/i;
const SECTION_AFTER_NAME = /\b(domicilio|clave|curp|fecha|sexo|nacionalidad|nationality|lugar de nacimiento)\b/i;

function looksLikeNameLine(t: string): boolean {
  const s = t.trim();
  if (s.length < 2 || /\d/.test(s) || NOT_NAME.test(s)) return false;
  return /^[A-Za-zÁÉÍÓÚáéíóúÑñÜü.'\- ]+$/.test(s);
}

/** Lines between the NOMBRE label and the next section (DOMICILIO…). */
function nameBlock(lines: string[]): string[] {
  const start = lines.findIndex((l) => /\bnombre\b/i.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  // "NOMBRE DIAZ" on the same line as the label
  const inline = lines[start].replace(/^.*?\bnombre\b\s*/i, "").trim();
  if (inline && looksLikeNameLine(inline)) out.push(inline);
  for (let i = start + 1; i < lines.length && out.length < 4; i++) {
    if (SECTION_AFTER_NAME.test(lines[i])) break;
    if (looksLikeNameLine(lines[i])) out.push(lines[i].trim());
  }
  return out;
}

export interface IdName {
  suggestedName: string | null;
  nameCandidates: string[];
}

/** Passport: "Apellidos / Surname" and "Nombres / Given names" labels. */
function passportName(lines: string[]): string | null {
  const after = (re: RegExp) => {
    const i = lines.findIndex((l) => re.test(l));
    if (i < 0) return "";
    const inline = lines[i].replace(re, "").replace(/^[\s/:]+/, "").replace(/^(surnames?|given names?)\s*/i, "").trim();
    if (inline && looksLikeNameLine(inline)) return inline;
    const next = lines[i + 1]?.trim() ?? "";
    return looksLikeNameLine(next) ? next : "";
  };
  const surnames = after(/\b(apellidos?|surnames?)\b/i);
  const given = after(/\b(nombres?|given names?)\b/i);
  return surnames && given ? `${given} ${surnames}` : null;
}

export async function extractIdName(dets: TextDetection[]): Promise<IdName> {
  const lines = rebuildLines(dets);
  const passport = passportName(lines);
  const block = passport ? [] : nameBlock(lines);

  // Chips the guard can tap to fix the name: prefer the NOMBRE block, never the address.
  const candidates = (block.length ? block : lines.filter(looksLikeNameLine).slice(0, 6)).map(cap);

  const ocrWords = new Set(lines.flatMap((l) => norm(l).split(/[^A-ZÑ]+/).filter(Boolean)));

  try {
    const response = await bedrock.messages.create({
      model: MODEL_ID,
      max_tokens: 300,
      system: SYSTEM,
      tools: [NAME_TOOL],
      tool_choice: { type: "tool", name: NAME_TOOL.name },
      messages: [{ role: "user", content: `Texto de la identificación:\n"""\n${lines.join("\n").slice(0, 3000)}\n"""` }],
    });
    for (const block of response.content) {
      if (block.type !== "tool_use" || block.name !== NAME_TOOL.name) continue;
      const f = block.input as Record<string, string | null>;
      const nombres = keepGrounded(f.nombres, ocrWords);
      const paterno = keepGrounded(f.apellidoPaterno, ocrWords);
      const materno = keepGrounded(f.apellidoMaterno, ocrWords);
      const full = [nombres, paterno, materno].filter(Boolean).join(" ").trim();
      if (full && full.split(/\s+/).length >= 2) {
        return { suggestedName: cap(full), nameCandidates: candidates };
      }
    }
  } catch (e) {
    console.error("extractIdName: Bedrock call failed, using layout fallback", e);
  }

  // Fallback without AI.
  if (passport) return { suggestedName: cap(passport), nameCandidates: candidates };
  // INE order is paterno / materno / nombres → show as "Nombres Paterno Materno".
  if (block.length >= 3) {
    const [pat, mat, ...nom] = block;
    return { suggestedName: cap([...nom, pat, mat].join(" ")), nameCandidates: candidates };
  }
  return { suggestedName: block.length ? cap(block.join(" ")) : null, nameCandidates: candidates };
}
