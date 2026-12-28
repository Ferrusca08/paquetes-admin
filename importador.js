/* ============================================================
   IMPORTADOR — lee lo que exporta el sistema anterior (Excel / CSV) y lo
   convierte en departamentos con residentes, cuota y saldo.

   Parte 1 (Imp): lectura e interpretación, sin pantalla. Se prueba con node.
   Parte 2 (Importador): la pantalla que usa consola.html.

   Nada se envía a terceros: el archivo se lee en el navegador.
   ============================================================ */
(function (root) {
"use strict";

const clean = (s) => (s == null ? "" : String(s)).replace(/\s+/g, " ").trim();
const fold = (s) => clean(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const round2 = (n) => Math.round(n * 100) / 100;

/* Same keys as functions/admin-resolver/import.ts */
const towerKey = (s) => fold(s).replace(/^(torre|tower|edificio|edif\.?|seccion|bloque|manzana)\s+/, "");
const unitKey = (s) => fold(s).replace(/^(departamento|depto\.?|dpto\.?|depa|unidad|apto\.?|casa|no\.|#)\s*(?=\S)/, "").replace(/\s+/g, "");

const FIELDS = [
  ["", "No usar"],
  ["condo", "Condominio"],
  ["unit", "Departamento"],
  ["tower", "Torre"],
  ["combo", "Torre y departamento juntos"],
  ["name", "Nombre"],
  ["last", "Apellidos"],
  ["phone", "Celular"],
  ["email", "Correo"],
  ["name2", "2.ª persona: nombre"],
  ["phone2", "2.ª persona: celular"],
  ["email2", "2.ª persona: correo"],
  ["fee", "Cuota mensual"],
  ["balance", "Saldo (debe / a favor)"],
  ["debt", "Adeudo"],
  ["credit", "Saldo a favor"],
];

/* ---------- Headers ---------- */
const SECOND = /inquilin|arrendatari|ocupante|2|segund|secundari|altern/;
const RULES = [
  ["", /^(fecha|folio|id|rfc|curp|clabe|referencia|estatus|estado|status|observaciones|notas|comentarios|indiviso|m2|superficie|pago|ultimo pago|recargo|interes|periodo|mes|concepto)\b/],
  ["condo", /^(nombre (de |del )?)?(condominio|fraccionamiento|conjunto|residencial|desarrollo)\b/],
  ["email", /correo|e-?mail|\bmail\b/],
  ["phone", /celular|^cel\b|telefono|^tel\b|movil|whatsapp|phone/],
  ["credit", /a favor|anticipo|credito/],
  ["debt", /adeudo|deuda|deudor|vencid|moros|por cobrar|por pagar|pendiente|\bdebe\b/],
  ["balance", /saldo|balance/],
  ["fee", /cuota|mantenimiento|mensualidad|\bfee\b/],
  ["last", /^apellidos?\b/],
  ["name", /nombre|residente|propietari|duen|condomin[oa]s?\b|copropietari|inquilin|arrendatari|habitante|titular|\bname\b|ocupante/],
  ["tower", /torre|tower|edificio|seccion|bloque|manzana|cluster|etapa/],
  ["unit", /departamento|\bdepto|\bdepa\b|\bdpto|unidad|\bunit\b|\bapto|apartamento|inmueble|propiedad|\bcasa\b|vivienda|\blote\b|^(no\.?|num\.?|numero)( interior| ext.*)?$|interior/],
];
function fieldOf(header) {
  const h = fold(header).replace(/[_:]+/g, " ").trim();
  if (!h || h.length > 60) return "";
  if (/^(nombre|name) (de |del |de la )?(torre|edificio)/.test(h)) return "tower";
  for (const [f, re] of RULES) if (re.test(h)) return f;
  return "";
}

function mapHeader(cells) {
  const used = new Set();
  return cells.map((c) => {
    let f = fieldOf(c);
    if (!f) return "";
    if (["name", "phone", "email"].includes(f)) {
      const second = SECOND.test(fold(c));
      if ((second && !/residente/.test(fold(c)) && used.size && used.has(f)) || used.has(f)) f += "2";
    }
    if (used.has(f)) return "";
    used.add(f);
    return f;
  });
}

/** Exports usually start with a title, the date, etc.: the header is the row that names most columns. */
function findHeader(rows) {
  let best = { row: -1, score: 1, cols: [] };
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const cols = mapHeader(rows[i]);
    const score = cols.filter(Boolean).length;
    if (score > best.score) best = { row: i, score, cols };
  }
  return best;
}

/* ---------- Values ---------- */
/** "$1,250.50", "(500.00)", "500-", "1.250,50" → number. null = empty. NaN = not an amount. */
function money(v) {
  if (typeof v === "number") return round2(v);
  let s = clean(v).replace(/mxn|m\.n\.|pesos|\$|\s/gi, "").replace(/−/g, "-");
  if (!s || /^-+$/.test(s)) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/-$/.test(s)) { neg = !neg; s = s.slice(0, -1); }
  if (/^-/.test(s)) { neg = !neg; s = s.slice(1); }
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s) || /^\d+,\d{2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
  return round2(neg ? -Number(s) : Number(s));
}
/** First valid Mexican mobile in the cell, as +52XXXXXXXXXX. */
function phone(v) {
  const raw = typeof v === "number" ? String(Math.round(v)) : clean(v);
  if (!raw) return { v: null };
  for (const part of raw.split(/[\/;,]| y | o /)) {
    let n = part.replace(/\D/g, "");
    if (n.length === 13 && n.startsWith("521")) n = n.slice(3);
    else if (n.length === 12 && n.startsWith("52")) n = n.slice(2);
    if (n.length === 10) return { v: "+52" + n };
  }
  return { v: null, bad: raw };
}
function email(v) {
  const raw = clean(v).toLowerCase();
  if (!raw) return { v: null };
  const hit = raw.split(/[\s;,\/<>]+/).find((p) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p));
  return hit ? { v: hit } : { v: null, bad: raw };
}
const NOBODY = /^(-+|n\/?a|s\/?n|vacio|vacia|desocupado|desocupada|sin (nombre|dato|residente|asignar).*|disponible|ninguno|x+|\.)$/;
function person(v) {
  const s = clean(v);
  if (s.length < 3 || NOBODY.test(fold(s)) || !/[a-záéíóúñü]/i.test(s)) return "";
  if (s !== s.toUpperCase()) return s.slice(0, 80);
  // ALL CAPS, as most systems export it.
  return s.toLowerCase().replace(/(^|[\s\-'.])([a-záéíóúñü])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\s(De|Del|La|Las|Los|Y)(?=\s)/g, (m) => m.toLowerCase()).slice(0, 80);
}

/** "Torre A - 101", "A-101", "A101", "Edificio 2 Depto 304B" → tower + unit. */
function splitUnit(v) {
  const s = clean(v);
  if (!s) return { tower: "", unit: "" };
  const words = s.replace(/\b(departamento|depto\.?|dpto\.?|depa|unidad|apto\.?|casa|interior|int\.?|no\.|n[uú]m\.?)(?=[\s\-#\d]|$)/gi, " ").replace(/#/g, " ");
  const t = clean(words.replace(/[\/,_|–—-]+/g, " "));
  const parts = t.split(" ").filter(Boolean);
  if (parts.length > 1 && /\d/.test(parts[parts.length - 1])) {
    const tower = parts.slice(0, -1).join(" ");
    if (/^(ph|gh|loc|local|lote|l)$/i.test(tower)) return { tower: "", unit: s };
    return { tower, unit: parts[parts.length - 1] };
  }
  const m = /^([A-Za-z]{1,2})(\d+[A-Za-z]?)$/.exec(t);
  if (m && !/^ph$/i.test(m[1])) return { tower: m[1], unit: m[2] };
  return { tower: "", unit: clean(words) || s };
}
const towerName = (s) => (/^[a-z0-9]{1,3}$/i.test(clean(s)) ? `Torre ${clean(s).toUpperCase()}` : clean(s));
const unitName = (s) => clean(s).replace(/^(departamento|depto\.?|dpto\.?|depa|unidad|apto\.?|no\.|#)\s*(?=\S)/i, "").slice(0, 30);

/* ---------- Files ---------- */
function decode(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { return new TextDecoder("windows-1252").decode(buf); } // Excel in Spanish saves CSV this way
}
function parseCSV(text) {
  text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const head = text.split("\n").slice(0, 10).join("\n");
  const count = (d) => head.split(d).length;
  const delim = [",", ";", "\t", "|"].sort((a, b) => count(b) - count(a))[0];
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"' && !cur) q = true;
    else if (c === delim) { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
/** One table per non-empty sheet. `rows` = real values; `shown` = as displayed (keeps "0101"). */
function sheetTables(X, buf, file) {
  const wb = X.read(buf, { type: "array" });
  return wb.SheetNames.map((sheet) => {
    const ws = wb.Sheets[sheet];
    // Merged cells keep the value only in the first one; repeat it downwards (one unit, several people).
    for (const m of ws["!merges"] || []) {
      if (m.e.r - m.s.r > 20 || m.e.c !== m.s.c) continue;
      const from = ws[X.utils.encode_cell(m.s)];
      if (from) for (let r = m.s.r + 1; r <= m.e.r; r++) ws[X.utils.encode_cell({ r, c: m.s.c })] = { ...from };
    }
    const opt = { header: 1, defval: "", blankrows: true };
    return { file, sheet, rows: X.utils.sheet_to_json(ws, { ...opt, raw: true }), shown: X.utils.sheet_to_json(ws, { ...opt, raw: false }) };
  }).filter((t) => t.rows.some((r) => r.some((c) => clean(c))));
}

/** Prepares a table: where the header is and what each column holds. */
function interpret(table) {
  const width = Math.max(...table.rows.slice(0, 500).map((r) => r.length), 0);
  const { row, cols } = findHeader(table.rows);
  const t = { ...table, width, headerRow: row, cols: Array.from({ length: width }, (_, i) => cols[i] || ""), owesNegative: false, repeat: "auto", use: row >= 0 };
  // Only one column for the apartment, and it carries the tower too ("A-101").
  if (!t.cols.includes("tower")) {
    const u = t.cols.indexOf("unit");
    if (u >= 0) {
      const vals = body(t).map((i) => clean(cell(t, i, u))).filter(Boolean).slice(0, 200);
      if (vals.length && vals.filter((v) => splitUnit(v).tower).length / vals.length >= 0.6) t.cols[u] = "combo";
    }
  }
  // Debt and credit already say everything a net balance says.
  if (["balance", "debt", "credit"].every((f) => t.cols.includes(f))) t.cols[t.cols.indexOf("balance")] = "";
  t.use = t.cols.includes("unit") || t.cols.includes("combo");
  return t;
}
const cell = (t, i, c) => (t.shown ? t.shown[i]?.[c] : t.rows[i]?.[c]) ?? "";
function body(t) { const out = []; for (let i = t.headerRow + 1; i < t.rows.length; i++) if (t.rows[i].some((c) => clean(c))) out.push(i); return out; }

/** With a file of residents and one of balances, people come from the one that has their contact details. */
function reconcile(tables) {
  const has = (t, f) => t.cols.includes(f);
  const contacts = tables.some((t) => t.use && has(t, "name") && (has(t, "email") || has(t, "phone")));
  if (!contacts) return;
  for (const t of tables) if (t.use && !t.touched && !has(t, "email") && !has(t, "phone")) t.cols = t.cols.map((f) => (/^(name|name2|last)$/.test(f) ? "" : f));
}

/* ---------- Build ---------- */
function build(tables, opts = {}) {
  const units = new Map();
  const errors = [], notes = [];
  const defTower = clean(opts.defaultTower) || "Torre única";
  let skippedTotals = 0, usesDefault = false, repeated = false;

  // One file may hold every condominium of the same administrator: load one at a time.
  const condos = new Map();
  for (const t of tables) if (t.use && t.cols.includes("condo")) for (const i of body(t)) {
    const v = clean(cell(t, i, t.cols.indexOf("condo")));
    if (v && !/^(gran |sub ?)?total/.test(fold(v))) condos.set(fold(v), condos.get(fold(v)) || v);
  }
  const chosen = condos.size === 1 ? [...condos.keys()][0] : fold(opts.condo);
  const condoList = [...condos.values()].sort((a, b) => a.localeCompare(b, "es"));
  if (condos.size > 1 && !condos.has(chosen)) {
    return { units: [], errors: [`El archivo trae ${condos.size} condominios. Elige cuál vas a cargar en este.`], notes: [], condos: condoList, usesDefault: false, skippedTotals: 0,
      totals: { towers: 0, units: 0, residents: 0, accounts: 0, owed: 0, owing: 0, inFavor: 0, favored: 0, fees: 0, noFee: 0, empty: 0, commonFee: null } };
  }

  for (const t of tables.filter((x) => x.use)) {
    const col = Object.fromEntries(FIELDS.map(([f]) => [f, f ? t.cols.indexOf(f) : -1]));
    const src = tables.length > 1 ? `${t.file}${t.sheet ? ` · ${t.sheet}` : ""}, ` : "";
    if (col.unit < 0 && col.combo < 0) { errors.push(`${src || t.file + ": "}indica qué columna tiene el departamento.`); continue; }
    if (col.balance >= 0 && (col.debt >= 0 || col.credit >= 0)) {
      errors.push(`${src || t.file + ": "}hay una columna de Saldo y otra de ${col.debt >= 0 ? "Adeudo" : "Saldo a favor"}; sumarlas contaría dos veces. Pon "No usar" en una.`);
      continue;
    }
    const raw = (i, f) => (col[f] >= 0 ? t.rows[i][col[f]] ?? "" : "");
    const txt = (i, f) => (col[f] >= 0 ? clean(cell(t, i, col[f])) : "");
    const amounts = new Map(); // unit key → { balance: [{v, name, line}], fee: [...] }

    for (const i of body(t)) {
      const line = `${src}fila ${i + 1}`;
      const first = fold(t.rows[i].find((c) => clean(c)));
      if (/^(gran |sub ?)?total(es)?\b|^suma\b/.test(first)) { skippedTotals++; continue; }
      if (condos.size > 1) {
        if (col.condo < 0) { errors.push(`${src}no dice de qué condominio es cada fila. Quítalo o indica la columna.`); break; }
        if (fold(txt(i, "condo")) !== chosen) continue;
      }
      let tower = txt(i, "tower"), number = txt(i, "unit");
      if (col.combo >= 0) { const s = splitUnit(txt(i, "combo")); tower = tower || s.tower; number = number || s.unit; }
      number = unitName(number);
      const nm = person([txt(i, "name"), txt(i, "last")].filter(Boolean).join(" "));
      const nm2 = person(txt(i, "name2"));
      const amt = {};
      for (const f of ["fee", "balance", "debt", "credit"]) {
        amt[f] = col[f] >= 0 ? money(raw(i, f)) : null;
        if (Number.isNaN(amt[f])) { if (number) errors.push(`${line}: "${clean(raw(i, f)).slice(0, 30)}" no es una cantidad.`); amt[f] = null; }
      }
      if (!number) {
        if (nm || nm2 || amt.balance || amt.debt || amt.credit) errors.push(`${line}: no tiene departamento${nm ? ` (${nm})` : ""}.`);
        continue;
      }
      if (!tower) { tower = defTower; usesDefault = true; } else tower = towerName(tower);
      const key = `${towerKey(tower)}|${unitKey(number)}`;
      let u = units.get(key);
      if (!u) units.set(key, (u = { key, tower, number, monthlyFee: null, balance: null, residents: [] }));

      const add = (name, ph, em) => {
        const p = phone(ph), e = email(em), who = `${u.tower} ${u.number}`;
        if (p.bad) notes.push(`${line}: el celular "${p.bad.slice(0, 30)}" no tiene 10 dígitos; se omite.`);
        if (e.bad) notes.push(`${line}: el correo "${e.bad.slice(0, 40)}" no es válido; se omite.`);
        if (!name) { if (p.v || e.v) notes.push(`${line}: ${who} tiene contacto pero no nombre; no se crea residente.`); return; }
        const same = u.residents.find((r) => fold(r.fullName) === fold(name));
        if (same) { same.phone = same.phone || p.v; same.email = same.email || e.v; }
        else u.residents.push({ fullName: name, phone: p.v, email: e.v });
      };
      add(nm, raw(i, "phone"), raw(i, "email"));
      if (col.name2 >= 0) add(nm2, raw(i, "phone2"), raw(i, "email2"));

      let bal = null;
      if (amt.balance !== null) bal = t.owesNegative ? -amt.balance : amt.balance;
      if (amt.debt !== null) bal = (bal || 0) + Math.abs(amt.debt);
      if (amt.credit !== null) bal = (bal || 0) - Math.abs(amt.credit);
      const a = amounts.get(key) || { balance: [], fee: [] };
      if (bal !== null) a.balance.push({ v: round2(bal) + 0, name: fold(nm), line });
      if (amt.fee !== null) a.fee.push({ v: Math.abs(amt.fee), line });
      amounts.set(key, a);
    }

    // Several rows per unit: the same amount repeated for each person, or one row per charge.
    const many = [...amounts.values()].filter((a) => a.balance.length > 1);
    t.repeats = many.length;
    if (many.length) repeated = true;
    const people = many.filter((a) => new Set(a.balance.map((x) => x.name).filter(Boolean)).size > 1).length;
    t.repeatMode = t.repeat !== "auto" ? t.repeat : people * 2 > many.length ? "same" : "sum";
    for (const [key, a] of amounts) {
      const u = units.get(key), who = `${u.tower} ${u.number}`;
      const put = (field, v, label) => {
        if (u[field] !== null && u[field] !== v) errors.push(`${who}: ${label} distint${field === "balance" ? "o" : "a"} en dos archivos (${fmt(u[field])} y ${fmt(v)}).`);
        else u[field] = v;
      };
      if (a.balance.length) {
        const vals = [...new Set(a.balance.map((x) => x.v))];
        if (t.repeatMode === "sum") put("balance", round2(a.balance.reduce((s, x) => s + x.v, 0)), "saldo");
        else if (vals.length === 1) put("balance", vals[0], "saldo");
        else errors.push(`${who}: tiene saldos distintos (${vals.slice(0, 3).map(fmt).join(", ")}). Elige "Sumar los renglones" o corrige el archivo.`);
      }
      if (a.fee.length) {
        const vals = [...new Set(a.fee.map((x) => x.v))];
        if (vals.length === 1) put("monthlyFee", vals[0], "cuota");
        else errors.push(`${who}: tiene cuotas distintas (${vals.slice(0, 3).map(fmt).join(", ")}).`);
      }
    }
  }

  const list = [...units.values()].sort((a, b) => a.tower.localeCompare(b.tower, "es", { numeric: true }) || a.number.localeCompare(b.number, "es", { numeric: true }));
  const seen = new Map();
  for (const u of list) for (const r of u.residents) {
    if (!r.email) continue;
    if (seen.has(r.email)) { notes.push(`${u.tower} ${u.number}: ${r.fullName} usa el mismo correo que ${seen.get(r.email)}; queda sin cuenta (cada cuenta necesita su propio correo).`); r.email = null; }
    else seen.set(r.email, `${r.fullName} (${u.tower} ${u.number})`);
  }
  const people = list.flatMap((u) => u.residents);
  const fees = list.map((u) => u.monthlyFee).filter((f) => f !== null);
  const freq = new Map(); fees.forEach((f) => f > 0 && freq.set(f, (freq.get(f) || 0) + 1));
  const owing = list.filter((u) => u.balance > 0), favor = list.filter((u) => u.balance < 0);
  const totals = {
    towers: new Set(list.map((u) => towerKey(u.tower))).size, units: list.length, residents: people.length, accounts: seen.size,
    owed: round2(owing.reduce((s, u) => s + u.balance, 0)), owing: owing.length,
    inFavor: round2(-favor.reduce((s, u) => s + u.balance, 0)), favored: favor.length,
    fees: fees.length, feeMin: fees.length ? Math.min(...fees) : null, feeMax: fees.length ? Math.max(...fees) : null,
    commonFee: [...freq].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    noFee: fees.length ? list.length - fees.length : 0, empty: list.filter((u) => !u.residents.length).length,
  };
  if (!list.length && !errors.length) errors.push("No encontramos departamentos en el archivo.");
  return { units: list, errors, notes, totals, condos: condoList, usesDefault, repeated, skippedTotals };
}
const fmt = (n) => n.toLocaleString("es-MX", { style: "currency", currency: "MXN", minimumFractionDigits: n % 1 ? 2 : 0 });

/** Batches for importUnits (max 20 units and about 40 people each). */
function batches(units, withMoney) {
  const out = []; let cur = [], n = 0;
  for (const u of units) {
    if (cur.length && (cur.length >= 20 || n + u.residents.length > 40)) { out.push(cur); cur = []; n = 0; }
    cur.push({ tower: u.tower, number: u.number, residents: u.residents, ...(withMoney ? { monthlyFee: u.monthlyFee, balance: u.balance } : {}) });
    n += u.residents.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

const Imp = { FIELDS, fieldOf, mapHeader, findHeader, money, phone, email, person, splitUnit, parseCSV, decode, sheetTables, interpret, reconcile, build, batches, towerKey, unitKey };
if (typeof module !== "undefined" && module.exports) { module.exports = Imp; return; }

/* ============================================================
   PANTALLA
   ============================================================ */
const esc = (s) => clean(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function loadXLSX() {
  if (root.XLSX) return Promise.resolve(root.XLSX);
  return new Promise((ok, ko) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
    s.onload = () => ok(root.XLSX); s.onerror = () => { s.remove(); ko(new Error("No se pudo cargar el lector de Excel. Revisa tu conexión o guarda el archivo como CSV.")); };
    document.head.appendChild(s);
  });
}
async function readFile(f) {
  if (f.size > 15 * 1024 * 1024) throw new Error(`${f.name} pesa más de 15 MB.`);
  const n = f.name.toLowerCase(), buf = await f.arrayBuffer();
  if (/\.(csv|txt|tsv)$/.test(n)) { const rows = parseCSV(decode(buf)); return rows.length ? [{ file: f.name, sheet: "", rows, shown: null }] : []; }
  if (/\.(xlsx|xlsm|xls|ods)$/.test(n)) return sheetTables(await loadXLSX(), buf, f.name);
  throw new Error(/\.pdf$/.test(n) ? "Un PDF no trae los datos en columnas. Pide el reporte en Excel o CSV." : `${f.name}: usa un archivo de Excel o CSV.`);
}

/**
 * Importador.mount(el, { finance: () => bool, onChange }) → { result(), reset(), send(gql, buildingId, onProgress) }
 */
function mount(el, { finance, onChange }) {
  const st = { tables: [], built: null, error: "", tower: "", condo: "", date: "", total: "", busy: false };
  const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date());
  const reset = () => { Object.assign(st, { tables: [], built: null, error: "", tower: "", condo: "", date: today(), total: "", busy: false }); draw(); };
  const rebuild = () => { st.built = st.tables.length ? build(st.tables, { defaultTower: st.tower, condo: st.condo }) : null; draw(); };

  async function take(files) {
    st.error = ""; st.busy = true; draw();
    try {
      for (const f of files) {
        if (st.tables.some((t) => t.file === f.name)) st.tables = st.tables.filter((t) => t.file !== f.name);
        const found = (await readFile(f)).map(interpret);
        if (!found.length) throw new Error(`${f.name} está vacío.`);
        st.tables.push(...found);
      }
      reconcile(st.tables);
    } catch (e) { st.error = e.message || "No se pudo leer el archivo."; }
    st.busy = false; rebuild();
  }

  const tableHtml = (t, k) => {
    const name = `${esc(t.file)}${t.sheet ? ` · ${esc(t.sheet)}` : ""}`;
    if (!t.use) return `<div class="imp-src"><div class="imp-src-h"><b>${name}</b><button type="button" class="btn btn-ghost btn-sm" data-use="${k}">Usar esta hoja</button></div></div>`;
    const rows = body(t).slice(0, 3);
    const money = ["balance", "debt", "credit"].some((f) => t.cols.includes(f));
    return `<div class="imp-src">
      <div class="imp-src-h"><b>${name}</b><button type="button" class="btn btn-ghost btn-sm" data-drop="${k}">Quitar</button></div>
      <div class="imp-scroll"><table class="imp-map"><thead><tr>${t.cols.map((f, c) => `<th><span title="${esc(t.headerRow >= 0 ? t.rows[t.headerRow][c] : "")}">${esc(t.headerRow >= 0 ? t.rows[t.headerRow][c] : `Columna ${c + 1}`) || "(sin título)"}</span>
        <select data-col="${k}:${c}" aria-label="Qué es la columna ${esc(t.headerRow >= 0 ? t.rows[t.headerRow][c] : c + 1)}" class="${f ? "on" : ""}">${FIELDS.map(([v, l]) => `<option value="${v}" ${v === f ? "selected" : ""}>${l}</option>`).join("")}</select></th>`).join("")}</tr></thead>
        <tbody>${rows.map((i) => `<tr>${t.cols.map((_, c) => `<td>${esc(cell(t, i, c)).slice(0, 60)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
      ${finance() && t.cols.includes("balance") ? `<label class="imp-opt">En la columna de saldo, un número positivo significa
        <select data-sign="${k}"><option value="0" ${t.owesNegative ? "" : "selected"}>que debe</option><option value="1" ${t.owesNegative ? "selected" : ""}>que tiene a favor</option></select></label>` : ""}
      ${finance() && money && t.repeats ? `<label class="imp-opt">${t.repeats} departamento${t.repeats === 1 ? " aparece" : "s aparecen"} en varios renglones
        <select data-repeat="${k}"><option value="sum" ${t.repeatMode === "sum" ? "selected" : ""}>Sumar los renglones (uno por cargo)</option><option value="same" ${t.repeatMode === "same" ? "selected" : ""}>Es el mismo saldo repetido (uno por persona)</option></select></label>` : ""}
    </div>`;
  };

  const listHtml = (title, items, cls) => items.length ? `<details class="imp-iss ${cls}" ${cls === "bad" ? "open" : ""}><summary>${title}</summary><ul>${items.slice(0, 100).map((x) => `<li>${esc(x)}</li>`).join("")}${items.length > 100 ? `<li>y ${items.length - 100} más</li>` : ""}</ul></details>` : "";

  function summaryHtml() {
    const b = st.built, t = b.totals, fin = finance();
    const hasMoney = t.fees || b.units.some((u) => u.balance !== null);
    const expect = money(st.total), diff = expect === null || Number.isNaN(expect) ? null : round2(t.owed - expect);
    return `
      ${b.condos.length > 1 ? `<div class="field"><label for="impCondo">Condominio que vas a cargar</label><select id="impCondo"><option value="">Elige uno de ${b.condos.length}</option>${b.condos.map((c) => `<option ${fold(c) === fold(st.condo) ? "selected" : ""}>${esc(c)}</option>`).join("")}</select><small>Los demás se cargan al dar de alta cada uno, con este mismo archivo.</small></div>` : ""}
      ${b.usesDefault ? `<div class="field imp-tower"><label for="impTower">El archivo no dice la torre. ¿Cómo se llama?</label><input id="impTower" maxlength="60" value="${esc(st.tower)}" placeholder="Torre única" /></div>` : ""}
      ${listHtml(`${b.errors.length} problema${b.errors.length === 1 ? "" : "s"} por corregir antes de cargar`, b.errors, "bad")}
      ${listHtml(`${b.notes.length} aviso${b.notes.length === 1 ? "" : "s"}: se puede cargar así`, b.notes, "warn")}
      ${!t.units ? "" : `<div class="ugrid imp-tot">
        <div class="u"><b class="num">${t.units}</b><span>Departamentos en ${t.towers} torre${t.towers === 1 ? "" : "s"}${t.empty ? ` · ${t.empty} sin residente` : ""}</span></div>
        <div class="u"><b class="num">${t.accounts}</b><span>Cuentas por crear · ${t.residents} residente${t.residents === 1 ? "" : "s"} en total</span></div>
        ${fin ? `<div class="u"><b class="num">${fmt(t.owed)}</b><span>Adeudo de ${t.owing} departamento${t.owing === 1 ? "" : "s"}</span></div>
        <div class="u"><b class="num">${fmt(t.inFavor)}</b><span>Saldo a favor de ${t.favored}</span></div>` : ""}
      </div>
      ${fin && t.fees ? `<p class="imp-p">Cuota mensual: ${t.feeMin === t.feeMax ? `${fmt(t.feeMin)} para todos` : `de ${fmt(t.feeMin)} a ${fmt(t.feeMax)}, cada departamento con la suya`}.${t.noFee ? ` ${t.noFee} sin cuota en el archivo: pagarán la general${t.commonFee ? ` (${fmt(t.commonFee)}, la más común)` : ""}.` : ""}</p>` : ""}
      ${!fin && hasMoney ? `<p class="imp-p imp-warn">El archivo trae cuotas o saldos, pero Finanzas no está contratado: no se van a cargar.</p>` : ""}
      ${fin && (t.owing || t.favored) ? `<div class="grid2">
        <div class="field"><label for="impDate">Saldos con corte al</label><input id="impDate" type="date" max="${today()}" value="${st.date}" /></div>
        <div class="field"><label for="impTotal">Adeudo total según el otro sistema</label><input id="impTotal" inputmode="decimal" value="${esc(st.total)}" placeholder="Para comprobar (opcional)" /><small id="impDiff" class="${diff === null ? "" : diff === 0 ? "ok" : "no"}">${diffText(diff)}</small></div></div>` : ""}
      <details class="imp-iss"><summary>Ver cómo quedará cada departamento</summary><div class="imp-scroll imp-tall"><table><thead><tr><th>Departamento</th><th>Residentes</th>${fin ? '<th class="r">Cuota</th><th class="r">Saldo</th>' : ""}</tr></thead><tbody>
        ${b.units.slice(0, 500).map((u) => `<tr><td><span class="t">${esc(u.tower)} · ${esc(u.number)}</span></td><td>${u.residents.map((r) => `${esc(r.fullName)} <span class="s">${esc(r.email || "sin cuenta")}</span>`).join("<br>") || '<span class="s">Sin residente</span>'}</td>${fin ? `<td class="r num">${u.monthlyFee === null ? '<span class="s">general</span>' : fmt(u.monthlyFee)}</td><td class="r num">${!u.balance ? '<span class="s">al corriente</span>' : u.balance > 0 ? `debe ${fmt(u.balance)}` : `a favor ${fmt(-u.balance)}`}</td>` : ""}</tr>`).join("")}
      </tbody></table></div></details>
      <p class="imp-p">Las cuentas se crean sin mandar correos. Las invitaciones se envían después, desde la ficha del condominio.</p>`}`;
  }
  const diffText = (d) => (d === null ? "" : d === 0 ? "✓ Coincide" : `${d > 0 ? "Sobran" : "Faltan"} ${fmt(Math.abs(d))} respecto al otro sistema`);

  function draw() {
    el.innerHTML = `
      <label class="imp-dropzone ${st.tables.length ? "small" : ""}"><input type="file" multiple accept=".xlsx,.xlsm,.xls,.ods,.csv,.txt,.tsv" />
        <b>${st.busy ? "Leyendo…" : st.tables.length ? "Agregar otro archivo" : "Elige el archivo que exportaron, o arrástralo aquí"}</b>
        ${st.tables.length ? "" : "<span>Excel o CSV, tal como sale de su sistema. Pueden ser varios: residentes en uno y saldos en otro.</span>"}</label>
      ${st.error ? `<p class="form-err" role="alert">${esc(st.error)}</p>` : ""}
      ${st.tables.map(tableHtml).join("")}
      ${st.built ? summaryHtml() : ""}`;
    const $ = (s) => el.querySelector(s), $$ = (s) => [...el.querySelectorAll(s)];
    const input = $("input[type=file]"), dz = $(".imp-dropzone");
    input.onchange = () => input.files.length && take([...input.files]);
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("over"); };
    dz.ondragleave = () => dz.classList.remove("over");
    dz.ondrop = (e) => { e.preventDefault(); if (e.dataTransfer.files.length) take([...e.dataTransfer.files]); };
    $$("[data-col]").forEach((s) => (s.onchange = () => {
      const [k, c] = s.dataset.col.split(":").map(Number), t = st.tables[k];
      if (s.value) t.cols = t.cols.map((f) => (f === s.value ? "" : f)); // a field lives in one column
      t.cols[c] = s.value; t.touched = true;
      const scroll = s.closest(".imp-scroll").scrollLeft;
      rebuild();
      const again = el.querySelector(`[data-col="${k}:${c}"]`);
      if (again) { again.closest(".imp-scroll").scrollLeft = scroll; again.focus({ preventScroll: true }); }
    }));
    $$("[data-sign]").forEach((s) => (s.onchange = () => { st.tables[s.dataset.sign].owesNegative = s.value === "1"; rebuild(); }));
    $$("[data-repeat]").forEach((s) => (s.onchange = () => { st.tables[s.dataset.repeat].repeat = s.value; rebuild(); }));
    $$("[data-drop]").forEach((b) => (b.onclick = () => { st.tables.splice(+b.dataset.drop, 1); rebuild(); }));
    $$("[data-use]").forEach((b) => (b.onclick = () => { st.tables[b.dataset.use].use = true; rebuild(); }));
    const tw = $("#impTower"); if (tw) tw.onchange = () => { st.tower = tw.value; rebuild(); };
    const cd = $("#impCondo"); if (cd) cd.onchange = () => { st.condo = cd.value; st.total = ""; rebuild(); };
    const dt = $("#impDate"); if (dt) dt.onchange = () => { st.date = dt.value; };
    const tt = $("#impTotal"); if (tt) tt.oninput = () => {
      st.total = tt.value; const v = money(tt.value), d = v === null || Number.isNaN(v) ? null : round2(st.built.totals.owed - v), out = $("#impDiff");
      out.textContent = diffText(d); out.className = d === null ? "" : d === 0 ? "ok" : "no";
    };
    onChange?.(st.built);
  }

  /** null = nothing to load. Throws the reason when it cannot be loaded yet. */
  function result() {
    if (st.busy) throw new Error("Espera a que termine de leerse el archivo.");
    if (!st.tables.length) { if (st.error) throw new Error(st.error); return null; }
    if (st.built.errors.length) throw new Error("Corrige los problemas del archivo antes de cargarlo, o quítalo.");
    if (finance() && !/^\d{4}-\d{2}-\d{2}$/.test(st.date)) throw new Error("Indica la fecha de corte de los saldos.");
    return st.built;
  }

  async function send(gql, buildingId, onProgress) {
    const b = result(), fin = finance(), parts = batches(b.units, fin);
    const sum = { towers: 0, units: 0, residents: 0, accounts: 0, owed: 0, inFavor: 0, warnings: [] };
    let done = 0;
    for (const units of parts) {
      const input = { buildingId, balanceDate: st.date || today(), units, ...(fin && b.totals.commonFee ? { defaultFee: b.totals.commonFee } : {}) };
      let r;
      // Repeating a batch is safe: whatever was saved is not duplicated.
      for (let tries = 0; ; tries++) {
        try { r = (await gql(`mutation($i:ImportUnitsInput!){ importUnits(input:$i){ towers units residents accounts owed inFavor warnings{ unit message } } }`, { i: input })).importUnits; break; }
        catch (e) { if (tries >= 2 || /sesi[oó]n/i.test(e.message)) throw e; await new Promise((ok) => setTimeout(ok, 1500 * (tries + 1))); }
      }
      for (const k of Object.keys(sum)) if (k !== "warnings") sum[k] = round2(sum[k] + r[k]);
      sum.warnings.push(...r.warnings);
      done += units.length; onProgress?.(done, b.units.length);
    }
    return sum;
  }
  reset();
  return { result, reset, send, redraw: rebuild };
}
root.Importador = { mount };
})(typeof window !== "undefined" ? window : globalThis);
