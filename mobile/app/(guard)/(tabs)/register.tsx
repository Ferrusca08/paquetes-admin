import { useState, useCallback, useEffect, useMemo, useRef, type ComponentRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Image,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { useCameraPermissions } from 'expo-camera';
import { QrScannerModal, LABEL_BARCODES } from '../../../components/QrScannerModal';
import { trackingCandidates } from '../../../lib/tracking';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { getOnDutyName } from '../../../lib/onDuty';
import {
  listResidents,
  getUploadUrl,
  processLabel,
  registerPackage,
  markPackageNoticed,
  parsePackageDictation,
} from '../../../lib/graphql/operations';
import { PageHeader, KeyboardAwareScrollView } from '../../../components/ui';
import { DictationCard } from '../../../components/DictationCard';
import { SelectField } from '../../../components/SelectField';
import { useOffline, isOnline, enqueueRegister, cacheGet, cacheSet } from '../../../lib/offline';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';
import { uploadToS3 } from '../../../lib/upload';
import { hasWhatsApp, openWhatsApp, packageMessage } from '../../../lib/whatsapp';

type Resident = {
  id: string;
  fullName: string;
  towerName?: string;
  unitNumber?: string;
  towerId: string;
  unitId: string;
  phone?: string | null;
  // People who live with the resident (added by them in the app).
  householdNames?: string[] | null;
};

type OCRResult = {
  suggestedName?: string;
  suggestedTowerName?: string;
  suggestedUnitNumber?: string;
  suggestedTrackingNumber?: string;
  suggestedCarrier?: string;
  rawText?: string;
  confidence?: number;
};

const client = generateClient();

// ─── Fuzzy tower matching (1-A) ─────────────────────────────
const norm = (s?: string) =>
  (s ?? '')
    .toString()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toUpperCase();

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[n];
}

// 0..1 similarity between an OCR-read tower and a known tower name.
function towerSim(ocr?: string, known?: string): number {
  const a = norm(ocr), b = norm(known);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  const dist = levenshtein(a, b);
  return 1 - dist / Math.max(a.length, b.length);
}

const TOWER_MATCH_THRESHOLD = 0.6;

// "torre, departamento y número de guía"
const listEs = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`);

// "Dublin · Depto 1003" — the department is what the guard confirms.
const deptLabel = (r: { towerName?: string; unitNumber?: string }) =>
  [r.towerName, r.unitNumber ? `Depto ${r.unitNumber}` : ''].filter(Boolean).join(' · ') || 'Departamento';

// Words that may sit between the tower and the unit on a label:
// "Dublin 1003", "Dublin Dpto 1003", "Torre Dublin, Depto. #1003", "1003 Dublin".
const LOC_CONNECTORS = new Set([
  'TORRE', 'TOWER', 'EDIFICIO', 'EDIF', 'ED', 'DEPTO', 'DPTO', 'DPT', 'DEPA', 'DEP',
  'DEPARTAMENTO', 'APTO', 'APT', 'APARTAMENTO', 'INT', 'INTERIOR', 'UNIDAD', 'NO',
  'NUM', 'NUMERO', 'N',
]);

// OCR token vs known tower name, tolerant to OCR typos ("DUBL1N", "HELSlNKI")
// but strict on short tokens so "DE" never matches "DUBLIN".
function tokenIsTower(tok: string, tower: string): boolean {
  if (tok === tower) return true;
  if (tok.length < 4 || tower.length < 4) return false;
  if (tower.startsWith(tok) && tok.length >= 5) return true; // truncated "BRUSE"
  const fixed = tok.replace(/0/g, 'O').replace(/1/g, 'I'); // digit-for-letter OCR slips
  if (fixed === tower) return true;
  return 1 - levenshtein(fixed, tower) / Math.max(fixed.length, tower.length) >= 0.75;
}

/**
 * The primary OCR signal: tower name and unit number written TOGETHER
 * ("DUBLIN 1003", "DUBLIN DPTO 1003", "DEPTO 1003 TORRE DUBLIN", "DUBLIN-1003",
 * "DUBLIN1003"). Only connector words may sit between them, so a "1003" in the
 * street address or a tower mentioned elsewhere on the label doesn't count.
 */
function towerUnitAdjacent(tokens: string[], towerName?: string, unitNumber?: string): boolean {
  const tower = norm(towerName).replace(/^TORRE\s+/, '');
  const unit = norm(unitNumber);
  if (!tower || !unit) return false;
  const towerParts = tower.split(/[^0-9A-ZÑ]+/).filter(Boolean);
  const k = towerParts.length;
  if (!k) return false;
  const glued = towerParts.join('');
  const isTowerAt = (i: number) =>
    k === 1
      ? tokenIsTower(tokens[i], towerParts[0])
      : tokenIsTower(tokens.slice(i, i + k).join(''), glued);
  const MAX_GAP = 3; // connector words allowed in between

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // Glued forms: "DUBLIN1003", "1003DUBLIN"
    if (t === glued + unit || t === unit + glued) return true;
    if (isTowerAt(i)) {
      // tower → unit
      for (let j = i + k, gap = 0; j < tokens.length && gap <= MAX_GAP; j++) {
        if (tokens[j] === unit) return true;
        if (!LOC_CONNECTORS.has(tokens[j])) break;
        gap++;
      }
      // unit → tower ("Depto 1003, Torre Dublin")
      for (let j = i - 1, gap = 0; j >= 0 && gap <= MAX_GAP; j--) {
        if (tokens[j] === unit) return true;
        if (!LOC_CONNECTORS.has(tokens[j])) break;
        gap++;
      }
    }
  }
  return false;
}

// Descripción del paquete: un toque, sin escribir.
const PACKAGE_TYPES: { id: string; label: string; icon: keyof typeof Feather.glyphMap }[] = [
  { id: 'CAJA', label: 'Caja', icon: 'package' },
  { id: 'SOBRE', label: 'Sobre', icon: 'mail' },
  { id: 'BOLSA', label: 'Bolsa', icon: 'shopping-bag' },
  { id: 'OTRO', label: 'Otro', icon: 'more-horizontal' },
];

// Paqueterías del dropdown (también se puede escribir otra).
const COMMON_CARRIERS = [
  'Amazon', 'Mercado Libre', 'DHL', 'FedEx', 'Estafeta', 'UPS', 'J&T Express', '99 Minutos',
  'Paquetexpress', 'iMile', 'Moova', 'Correos de México', 'Redpack', 'Sendex',
];

export default function RegisterPackageScreen() {
  const { user } = useAuth();
  const { online } = useOffline();

  // Destino: torre + departamento → el titular del depto (a quien se notifica).
  const [tower, setTower] = useState('');
  const [unit, setUnit] = useState('');
  const [selectedResident, setSelectedResident] = useState<Resident | null>(null);
  // Candidatos cuando el OCR no pudo decidir solo (se eligen con un toque).
  const [residents, setResidents] = useState<Resident[]>([]);
  const [allResidents, setAllResidents] = useState<Resident[]>([]);

  // Foto + OCR
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [photoKey, setPhotoKey] = useState<string | null>(null);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrResult, setOcrResult] = useState<OCRResult | null>(null);

  // Datos del paquete
  const [trackingNumber, setTrackingNumber] = useState(''); // número de guía
  const [recipientName, setRecipientName] = useState(''); // como dice la etiqueta
  const [carrier, setCarrier] = useState(''); // paquetería
  const [packageType, setPackageType] = useState(''); // CAJA | SOBRE | BOLSA | OTRO
  const [packageDescription, setPackageDescription] = useState(''); // solo si es "Otro"
  // Campos que el OCR no pudo leer (se avisan junto a la foto).
  const [missing, setMissing] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);

  // Tracking number from the label barcode (read on the phone, works offline).
  const [barcodeOpen, setBarcodeOpen] = useState(false);
  const [camPerm, requestCamPerm] = useCameraPermissions();

  // Voice dictation. Fields filled by dictation are not overwritten by a later
  // label OCR (the guard said them explicitly).
  const [dictating, setDictating] = useState(false);
  const dictated = useRef({ carrier: false, tracking: false, recipient: false, resident: false });
  const scrollRef = useRef<ComponentRef<typeof KeyboardAwareScrollView>>(null);

  // ─── Resident search ──────────────────────────────────────

  const selectResident = (r: Resident) => {
    setSelectedResident(r);
    setResidents([]);
    setTower(r.towerName ?? '');
    setUnit(r.unitNumber ?? '');
  };

  // Every resident of the building — from the API when online (and cached on
  // the phone), from the cache when offline.
  const loadAllResidents = useCallback(async (): Promise<Resident[]> => {
    if (!user?.buildingId) return [];
    const key = `residents_${user.buildingId}`;
    if (isOnline()) {
      try {
        const result = await client.graphql({
          query: listResidents,
          variables: { buildingId: user.buildingId, limit: 500 },
        });
        const items = (result as { data: { listResidents: { items: Resident[] } } }).data.listResidents.items;
        cacheSet(key, items);
        setAllResidents(items);
        return items;
      } catch {
        // fall through to the cache
      }
    }
    const cached = (await cacheGet<Resident[]>(key))?.data ?? [];
    setAllResidents(cached);
    return cached;
  }, [user?.buildingId]);

  // Keep the offline copy fresh.
  useEffect(() => {
    loadAllResidents();
  }, [online, loadAllResidents]);

  // Torres del edificio (para los botones de "Torre").
  const towers = useMemo(
    () => [...new Set(allResidents.map((r) => r.towerName).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b)),
    [allResidents],
  );

  // Torre + departamento escritos → el residente titular de ese depto.
  // Si viven varios registrados, gana el que coincide con el destinatario.
  const unitResidents = useMemo(() => {
    if (!tower || !unit.trim()) return [];
    return allResidents.filter((r) => norm(r.towerName) === norm(tower) && norm(r.unitNumber) === norm(unit));
  }, [allResidents, tower, unit]);

  useEffect(() => {
    if (!unitResidents.length) {
      setSelectedResident((cur) => (cur && norm(cur.towerName) === norm(tower) && norm(cur.unitNumber) === norm(unit) ? cur : null));
      return;
    }
    setSelectedResident((cur) => {
      if (cur && unitResidents.some((r) => r.id === cur.id)) return cur;
      const rn = norm(recipientName);
      const byName = rn
        ? unitResidents.find((r) => [r.fullName, ...(r.householdNames ?? [])].some((n) => norm(n).split(/\s+/).some((w) => w.length > 2 && rn.includes(w))))
        : undefined;
      return byName ?? unitResidents[0];
    });
  }, [unitResidents, tower, unit, recipientName]);

  // OCR → torre real del edificio (tolera "Dubln", "TORRE DUBLIN").
  const matchTower = (t?: string | null) => {
    if (!t) return '';
    let best = { name: '', s: 0 };
    for (const name of towers) {
      const s = towerSim(t.replace(/^torre\s+/i, ''), name);
      if (s > best.s) best = { name, s };
    }
    return best.s >= TOWER_MATCH_THRESHOLD ? best.name : '';
  };

  // Resolves the destination resident from the OCR result by scoring EVERY
  // resident against all available signals: the structured suggestions AND the
  // raw OCR text. Carrier labels (Moova, DHL, e-commerce) embed the tower + unit
  // in a free-form address line with no "Depto"/"#" keyword — so instead of
  // relying on regex, we check whether each resident's real tower name and unit
  // number actually appear in the scanned text. Robust to formatting, rotation
  // noise, and street-number false positives (1-A fuzzy tower, 1-B scored).
  // Returns 'selected' | 'ambiguous' | 'none'.
  const resolveResident = useCallback(
    async (ocr: OCRResult): Promise<'selected' | 'ambiguous' | 'none'> => {
      if (!user?.buildingId) return 'none';
      try {
        // ⚠️ MVP SHORTCUT — does not scale. Fetches every resident (capped at 500)
        // and scores client-side: O(N) per scan, and residents beyond 500 are
        // silently truncated → missed matches. Commercial phase: add a GSI on
        // residents by unit (BLDG#<id>#U#<unit>) and a server-side resolver
        // (matchResidentByLabel) that queries only the candidate units. Migrate
        // before any building exceeds ~400 residents. See project memory.
        const all = await loadAllResidents();

        const textNorm = norm(ocr.rawText);
        // Tokenize the raw text so a unit like "1003" matches as a whole token
        // and not inside a tracking number (e.g. "…00100035").
        const tokenList = textNorm.split(/[^0-9a-zñ]+/i).filter(Boolean);
        const textTokens = new Set(tokenList);
        const ocrUnit = norm(ocr.suggestedUnitNumber);

        const scored = all
          .map((r) => {
            const unit = norm(r.unitNumber);
            const tower = norm(r.towerName);
            // The label may be addressed to the resident OR to someone who lives
            // with them; score the best-matching name.
            const nameHits1 = (n: string) =>
              norm(n).split(/\s+/).filter((t) => t.length > 2 && textTokens.has(t)).length;
            let nameHits = nameHits1(r.fullName);
            let member: string | null = null;
            for (const h of r.householdNames ?? []) {
              const hits = nameHits1(h);
              if (hits > nameHits) {
                nameHits = hits;
                member = h;
              }
            }

            const unitMatch = !!unit && ((!!ocrUnit && ocrUnit === unit) || textTokens.has(unit));
            const towerMatch =
              !!tower &&
              ((!!ocr.suggestedTowerName &&
                towerSim(ocr.suggestedTowerName, r.towerName) >= TOWER_MATCH_THRESHOLD) ||
                textNorm.includes(tower));

            // PRIMARY signal: "Dublin 1003" / "Dublin dpto 1003" written together.
            // Also accept the backend's structured pair (e.g. "Torre Dublin … Depto 1003").
            const pair =
              towerUnitAdjacent(tokenList, r.towerName, r.unitNumber) ||
              (!!ocrUnit && ocrUnit === unit && !!ocr.suggestedTowerName &&
                towerSim(ocr.suggestedTowerName, r.towerName) >= 0.8);

            let score = 0;
            if (pair) score += 10;
            if (unitMatch) score += 3;
            if (towerMatch) score += 2;
            score += Math.min(nameHits, 3);
            return { r, score, pair, unitMatch, towerMatch, nameHits, member };
          })
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score);

        if (scored.length === 0) return 'none';

        const pickResident = (s: (typeof scored)[number]) => {
          selectResident(s.r);
          // Addressed to a household member → show their name as the recipient.
          if (s.member && s.nameHits >= 2 && !dictated.current.recipient) {
            setRecipientName(s.member);
          }
        };

        // 1) Tower + unit found together → that's the destination. If several
        //    residents share that unit (or two pairs were read), the name decides.
        const pairs = scored.filter((s) => s.pair);
        const pairUnits = new Set(pairs.map((s) => `${norm(s.r.towerName)}|${norm(s.r.unitNumber)}`));
        if (pairs.length === 1) {
          pickResident(pairs[0]);
          return 'selected';
        }
        if (pairs.length > 1) {
          const [p1, p2] = pairs; // already sorted by score (name hits break ties)
          if (pairUnits.size === 1 && p1.nameHits > p2.nameHits) {
            pickResident(p1);
            return 'selected';
          }
          setResidents(pairs.slice(0, 6).map((s) => s.r));
          return 'ambiguous';
        }

        // 2) Fallback: tower and unit seen separately, corroborated by the name.
        const best = scored[0];
        const runnerUp = scored[1];
        // Confident when the unit matches AND it's corroborated by the tower or
        // the name, and the winner is clearly ahead of the runner-up.
        const strong = best.unitMatch && (best.towerMatch || best.nameHits >= 2);
        const clear = best.score - (runnerUp?.score ?? 0) >= 2;

        if (strong && clear) {
          pickResident(best);
          return 'selected';
        }
        setResidents(scored.slice(0, 6).map((s) => s.r)); // ranked candidates
        return 'ambiguous';
      } catch {
        return 'none';
      }
    },
    [user?.buildingId, loadAllResidents],
  );

  // ─── Photo & OCR (core) ───────────────────────────────────

  const pickPhoto = async () => {
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Permiso requerido', 'Necesitamos acceso a la cámara para tomar la foto de la etiqueta.');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      quality: 0.8,
      allowsEditing: false,
    });
    if (result.canceled || !result.assets[0]) return;

    const uri = result.assets[0].uri;
    setPhotoUri(uri);
    // New photo = new package → clear what the guard didn't dictate.
    const d = dictated.current;
    if (!d.resident) {
      setSelectedResident(null);
      setResidents([]);
      setTower('');
      setUnit('');
    }
    if (!d.tracking) setTrackingNumber('');
    if (!d.recipient) setRecipientName('');
    if (!d.carrier) setCarrier('');
    setMissing([]);
    // Offline: keep the photo on the phone; it is uploaded when the record syncs.
    if (!isOnline()) {
      setPhotoKey(null);
      setOcrResult(null);
      return;
    }
    await uploadAndOcr(uri);
  };

  const uploadAndOcr = async (uri: string) => {
    if (!user?.buildingId) {
      Alert.alert(
        'Sin edificio asignado',
        'Tu usuario no tiene un edificio asignado. Cierra sesión y vuelve a entrar.',
      );
      return;
    }
    setOcrLoading(true);
    try {
      // 1 — Get presigned URL
      const urlResult = await client.graphql({
        query: getUploadUrl,
        variables: {
          input: { buildingId: user.buildingId, fileExtension: 'jpg', purpose: 'label' },
        },
      });
      const { uploadUrl, key } = (urlResult as {
        data: { getUploadUrl: { uploadUrl: string; key: string } };
      }).data.getUploadUrl;

      // 2 — Upload to S3 (native binary upload; fails loudly if the file isn't readable)
      await uploadToS3(uploadUrl, uri);
      setPhotoKey(key);

      // 3 — Run OCR
      const ocrRes = await client.graphql({
        query: processLabel,
        variables: { input: { s3Key: key } },
      });
      const ocr = (ocrRes as { data: { processLabel: OCRResult } }).data.processLabel;
      setOcrResult(ocr);

      // Auto-fill package fields from OCR (dictated values win).
      const d = dictated.current;
      if (ocr.suggestedCarrier && !d.carrier) setCarrier(ocr.suggestedCarrier);
      if (ocr.suggestedTrackingNumber && !d.tracking) setTrackingNumber(ocr.suggestedTrackingNumber);
      if (ocr.suggestedName && !d.recipient) setRecipientName(ocr.suggestedName);

      const notRead: string[] = [];
      if (!ocr.suggestedTrackingNumber && !d.tracking) notRead.push('número de guía');
      if (!ocr.suggestedName && !d.recipient) notRead.push('destinatario');
      if (!ocr.suggestedCarrier && !d.carrier) notRead.push('paquetería');

      // Resident already chosen by dictation → keep it.
      if (!d.resident) {
        // 1) Torre + depto read from the label and that unit exists → done.
        const t = matchTower(ocr.suggestedTowerName);
        const u = (ocr.suggestedUnitNumber ?? '').toUpperCase();
        const unitExists = !!t && !!u && allResidents.some((r) => norm(r.towerName) === norm(t) && norm(r.unitNumber) === norm(u));
        if (unitExists) {
          setTower(t);
          setUnit(u);
        } else {
          // 2) Fallback: score every resident against the raw label text + name.
          const result = await resolveResident(ocr);
          if (result === 'none') {
            if (t) setTower(t);
            if (u) setUnit(u);
            if (!t) notRead.unshift('torre');
            if (!u) notRead.unshift('departamento');
          } else if (result === 'ambiguous') {
            Alert.alert('Confirma el departamento', 'La etiqueta no es clara. Elige el departamento correcto de la lista.');
          }
        }
      }
      setMissing(notRead);
    } catch (e: any) {
      if (isOnline()) {
        const msg = e?.errors?.[0]?.message;
        Alert.alert(
          'No se pudo leer la etiqueta',
          msg && !/network/i.test(msg) ? msg : 'Toma la foto de nuevo o llena los campos a mano.',
        );
      }
      // Lost connection mid-upload: the photo stays and is sent with the record.
    } finally {
      setOcrLoading(false);
    }
  };

  // ─── Voice dictation ──────────────────────────────────────

  const handleDictation = async (text: string) => {
    if (!user?.buildingId) {
      Alert.alert('Sin edificio asignado', 'Tu usuario no tiene un edificio asignado.');
      return;
    }
    if (!isOnline()) {
      Alert.alert('Sin conexión', 'El dictado necesita internet. Llena los datos a mano; el registro se enviará después.');
      return;
    }
    setDictating(true);
    try {
      const res = await client.graphql({
        query: parsePackageDictation,
        variables: { buildingId: user.buildingId, text },
      });
      const r = (res as { data: { parsePackageDictation: OCRResult } }).data.parsePackageDictation;
      const d = dictated.current;
      if (r.suggestedCarrier) { setCarrier(r.suggestedCarrier); d.carrier = true; }
      if (r.suggestedTrackingNumber) { setTrackingNumber(r.suggestedTrackingNumber); d.tracking = true; }
      if (r.suggestedName) { setRecipientName(r.suggestedName); d.recipient = true; }

      const hasTarget = !!(r.suggestedUnitNumber || r.suggestedTowerName || r.suggestedName);
      if (!hasTarget) {
        Alert.alert('Sin departamento', 'No entendí a qué departamento va. Menciona torre y departamento, ej. "Dublin 1003".');
        return;
      }
      setSelectedResident(null);
      const match = await resolveResident(r);
      if (match === 'selected') {
        d.resident = true;
      } else if (match === 'ambiguous') {
        Alert.alert('Confirma el departamento', 'Elige el departamento correcto de la lista.');
      } else {
        Alert.alert('Departamento no encontrado', 'No encontré ese departamento. Escríbelo, ej. "Dublin 1003".');
      }
    } catch {
      Alert.alert('Dictado', 'No se pudo interpretar el dictado. Intenta de nuevo o llena los campos a mano.');
    } finally {
      setDictating(false);
    }
  };

  // ─── Barcode → tracking number ────────────────────────────

  const openBarcode = async () => {
    if (!camPerm?.granted) {
      const r = await requestCamPerm();
      if (!r.granted) {
        Alert.alert('Permiso requerido', 'Necesitamos la cámara para leer el código de barras.');
        return;
      }
    }
    setBarcodeOpen(true);
  };

  const applyTracking = (tracking: string, detectedCarrier?: string) => {
    setTrackingNumber(tracking);
    dictated.current.tracking = true; // a later label OCR won't overwrite it
    if (detectedCarrier && !carrier.trim()) setCarrier(detectedCarrier);
    setMissing((m) => m.filter((x) => x !== 'número de guía'));
  };

  const onBarcodes = (codes: string[]) => {
    setBarcodeOpen(false);
    const cands = trackingCandidates(codes);
    if (!cands.length) {
      Alert.alert('No se encontró la guía', 'Ningún código parece un número de guía. Acerca la cámara al código de barras principal o escríbela a mano.');
      return;
    }
    // One clear winner → use it; otherwise let the guard pick (max 3).
    if (cands.length === 1 || cands[0].score - cands[1].score >= 25) {
      applyTracking(cands[0].tracking, cands[0].carrier);
      return;
    }
    Alert.alert(
      '¿Cuál es el número de guía?',
      'La etiqueta tiene varios códigos.',
      [
        ...cands.slice(0, 3).map((c) => ({
          text: c.carrier ? `${c.tracking} · ${c.carrier}` : c.tracking,
          onPress: () => applyTracking(c.tracking, c.carrier),
        })),
        { text: 'Cancelar', style: 'cancel' as const },
      ],
    );
  };

  // ─── Submit ───────────────────────────────────────────────

  const handleSubmit = async () => {
    if (!photoKey && !photoUri) {
      Alert.alert('Falta la foto', 'Toma la foto de la etiqueta del paquete.');
      return;
    }
    if (!tower || !unit.trim()) {
      Alert.alert('Falta torre o departamento', 'Elige la torre y escribe el departamento del paquete.');
      return;
    }
    if (!selectedResident) {
      Alert.alert('Departamento sin residentes', `No hay residentes registrados en ${tower} ${unit}. Revisa el número o avisa a administración.`);
      return;
    }
    if (!packageType) {
      Alert.alert('Falta la descripción', 'Elige si es caja, sobre, bolsa u otro.');
      return;
    }
    if (packageType === 'OTRO' && !packageDescription.trim()) {
      Alert.alert('Describe el paquete', 'Escribe qué tipo de paquete es (ej. tubo, caja de vino).');
      return;
    }
    if (!trackingNumber.trim()) {
      Alert.alert('Falta número de guía', 'Escribe el número de guía que viene en la etiqueta.');
      return;
    }
    if (!user?.buildingId) return;

    setSubmitting(true);
    try {
      // Shared caseta phone: whoever is on duty received it.
      const receivedBy = getOnDutyName()?.trim();

      const input = {
        buildingId: user.buildingId,
        towerId: selectedResident.towerId,
        unitId: selectedResident.unitId,
        residentId: selectedResident.id,
        carrier: carrier.trim() || undefined,
        trackingNumber: trackingNumber.trim().toUpperCase(),
        receivedByName: receivedBy || undefined,
        recipientName: recipientName.trim() || undefined,
        packageType,
        packageDescription: packageType === 'OTRO' ? packageDescription.trim() : undefined,
      };
      const saveOffline = async () => {
        await enqueueRegister({
          input,
          photoUri: photoUri ?? undefined,
          label: `${carrier || 'Paquete'} · ${[selectedResident.towerName, selectedResident.unitNumber].filter(Boolean).join(' ')}`,
        });
        Alert.alert(
          'Guardado sin conexión',
          `Departamento: ${deptLabel(selectedResident)}\n\nSe enviará solo cuando vuelva la señal y entonces se le avisará al residente.`,
          [{ text: 'Listo', onPress: resetForm }],
        );
      };
      // No photo uploaded (offline when taken) or no connection now → queue it.
      if (!photoKey || !isOnline()) {
        await saveOffline();
        return;
      }
      let result;
      try {
        result = await client.graphql({
          query: registerPackage,
          variables: { input: { ...input, labelPhotoKey: photoKey } },
        });
      } catch (e: any) {
        // Connection dropped while sending → queue instead of losing it.
        if (!e?.errors?.length || /network/i.test(String(e?.errors?.[0]?.message ?? e?.message))) {
          await saveOffline();
          return;
        }
        throw e;
      }
      const pkg = (result as { data: { registerPackage: { id: string; buildingId: string; residentName: string; residentReachable?: boolean | null } } })
        .data.registerPackage;

      if (pkg.residentReachable === false) {
        // No app → nobody was notified. Ask the guard to tell them now.
        const noticed = (via: string) =>
          (client.graphql({ query: markPackageNoticed, variables: { buildingId: pkg.buildingId, packageIds: [pkg.id], via } }) as Promise<unknown>)
            .catch(() => undefined)
            .finally(resetForm);
        const phone = selectedResident.phone;
        const wa = hasWhatsApp(phone);
        Alert.alert(
          wa ? 'Avísale por WhatsApp o interfón' : 'Avísale por interfón',
          `${pkg.residentName} no usa la app, así que no le llegó ningún aviso.\n\n${wa ? 'Mándale un WhatsApp (ya va escrito) o llámale por interfón.' : 'Llámale por interfón.'} Si no contesta, queda en "Por avisar" en tu inicio.`,
          [
            { text: 'Después', style: 'cancel', onPress: resetForm },
            ...(wa
              ? [{
                  text: 'WhatsApp',
                  onPress: () =>
                    openWhatsApp(
                      phone,
                      packageMessage({ residentName: pkg.residentName, carriers: [carrier.trim() || 'Paquete'], unitLabel: deptLabel(selectedResident) }),
                      () => noticed('WHATSAPP'),
                    ).finally(resetForm),
                }]
              : []),
            { text: 'Ya le avisé por interfón', onPress: () => noticed('INTERFON') },
          ],
        );
        return;
      }

      Alert.alert('Paquete registrado exitosamente', undefined, [{ text: 'Listo', onPress: resetForm }]);
    } catch (e) {
      Alert.alert('Error', 'No se pudo registrar el paquete. Intenta de nuevo.');
    } finally {
      setSubmitting(false);
    }
  };

  const resetForm = () => {
    setTower('');
    setUnit('');
    setMissing([]);
    setSelectedResident(null);
    setResidents([]);
    setPhotoUri(null);
    setPhotoKey(null);
    setOcrResult(null);
    setCarrier('');
    setTrackingNumber('');
    setRecipientName('');
    setPackageType('');
    setPackageDescription('');
    dictated.current = { carrier: false, tracking: false, recipient: false, resident: false };
  };

  // ─── Render ───────────────────────────────────────────────

  return (
    <KeyboardAwareScrollView
      ref={scrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
    >
      <PageHeader flush title="Registrar paquete" subtitle="Toma la foto de la etiqueta, revisa los datos y registra" />

      {!online && (
        <View style={styles.offlineNote}>
          <Feather name="wifi-off" size={16} color={colors.gray700} />
          <Text style={styles.offlineNoteText}>
            Sin conexión: puedes registrar igual. La foto se guarda en el teléfono y todo se envía al volver la señal. El
            la lectura con IA y el dictado no están disponibles; llena los campos a mano.
          </Text>
        </View>
      )}

      {/* Voice dictation — fills resident + package data in one go */}
      {online && <DictationCard onSubmit={handleDictation} busy={dictating} />}

      {/* STEP 1 — Photo (core) */}
      <SectionHeader number="1" title="Foto de etiqueta" />

      {photoUri ? (
        <View style={styles.photoContainer}>
          <Image source={{ uri: photoUri }} style={styles.photo} resizeMode="cover" />
          {ocrLoading && (
            <View style={styles.ocrOverlay}>
              <ActivityIndicator color={colors.white} />
              <Text style={styles.ocrOverlayText}>La IA está leyendo la etiqueta…</Text>
            </View>
          )}
          <TouchableOpacity style={styles.retakeButton} onPress={pickPhoto}>
            <Text style={styles.retakeText}>Retomar foto</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <TouchableOpacity style={styles.photoPlaceholder} onPress={pickPhoto} activeOpacity={0.7}>
          <Feather name="camera" size={36} color={colors.gray400} style={styles.photoIcon} />
          <Text style={styles.photoText}>Tomar foto de etiqueta</Text>
          <Text style={styles.photoSubtext}>La IA lee torre, departamento, guía, destinatario y paquetería</Text>
        </TouchableOpacity>
      )}

      {missing.length > 0 && !ocrLoading && (
        <View style={styles.missingNote}>
          <Feather name="alert-circle" size={15} color={colors.gray700} />
          <Text style={styles.missingText}>
            No se leyó {listEs(missing)}. Intenta tomar la foto de nuevo o {missing.length > 1 ? 'llénalos' : 'llénalo'} manualmente.
          </Text>
        </View>
      )}

      {/* STEP 2 — Datos de la etiqueta */}
      <SectionHeader number="2" title="Datos de la etiqueta" />

      <Text style={styles.label}>Torre</Text>
      <SelectField
        value={tower}
        options={towers}
        onChange={(t) => { setTower(t); setSelectedResident(null); setResidents([]); dictated.current.resident = false; }}
        title="Elige la torre"
        placeholder="Selecciona la torre"
        accessibilityLabel="Torre"
      />

      <Text style={styles.label}>Departamento</Text>
      <TextInput
        style={styles.input}
        value={unit}
        onChangeText={(t) => { setUnit(t.toUpperCase()); setSelectedResident(null); setResidents([]); dictated.current.resident = false; }}
        placeholder="Ej. 1003"
        keyboardType="number-pad"
        placeholderTextColor={colors.gray400}
        autoCapitalize="characters"
        autoCorrect={false}
        accessibilityLabel="Departamento"
      />
      {selectedResident ? (
        <View style={styles.selectedCard}>
          <Text style={styles.selectedName}>
            <Feather name="check" size={14} color={colors.primaryDark} /> {deptLabel(selectedResident)}
          </Text>
          <Text style={styles.selectedUnit}>Se avisará a: {selectedResident.fullName}</Text>
          {!!selectedResident.householdNames?.length && (
            <Text style={styles.selectedUnit} numberOfLines={2}>
              También viven: {selectedResident.householdNames.join(', ')}
            </Text>
          )}
        </View>
      ) : (
        !!tower && !!unit.trim() && unitResidents.length === 0 && allResidents.length > 0 && (
          <Text style={styles.errorText}>No hay residentes registrados en {tower} {unit}.</Text>
        )
      )}

      {/* OCR couldn't decide alone → pick the department with one tap */}
      {residents.length > 0 && !selectedResident && (
        <View style={styles.dropdown}>
          <Text style={styles.dropdownHint}>¿A cuál departamento va?</Text>
          {residents.map((r) => (
            <TouchableOpacity key={r.id} style={styles.dropdownItem} onPress={() => selectResident(r)}>
              <Text style={styles.dropdownName}>{deptLabel(r)}</Text>
              <Text style={styles.dropdownUnit}>Titular: {r.fullName}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      <Text style={styles.label}>Número de guía</Text>
      <View style={styles.trackRow}>
        <TextInput
          style={[styles.input, { flex: 1 }]}
          value={trackingNumber}
          onChangeText={(t) => setTrackingNumber(t.toUpperCase())}
          placeholder="Ej. TBM779205110009"
          placeholderTextColor={colors.gray400}
          autoCapitalize="characters"
          autoCorrect={false}
          accessibilityLabel="Número de guía"
        />
        <TouchableOpacity
          style={styles.scanBtn}
          onPress={openBarcode}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Leer la guía con el código de barras"
        >
          <Feather name="maximize" size={18} color={colors.white} />
          <Text style={styles.scanBtnText}>Escanear</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.helperText}>Escanea el código de barras de la etiqueta: la guía sale exacta.</Text>
      <QrScannerModal
        visible={barcodeOpen}
        title="Apunta al código de barras de la guía"
        barcodeTypes={LABEL_BARCODES}
        collectMs={1200}
        onCollect={onBarcodes}
        onClose={() => setBarcodeOpen(false)}
        wide
      />

      <Text style={styles.label}>Destinatario (como dice la etiqueta)</Text>
      <TextInput
        style={styles.input}
        value={recipientName}
        onChangeText={setRecipientName}
        placeholder="Ej. Miguel Ángel Díaz"
        placeholderTextColor={colors.gray400}
        autoCapitalize="words"
        accessibilityLabel="Destinatario"
      />

      <Text style={styles.label}>Paquetería</Text>
      <SelectField
        value={carrier}
        options={COMMON_CARRIERS}
        onChange={setCarrier}
        title="Elige la paquetería"
        placeholder="Selecciona la paquetería"
        accessibilityLabel="Paquetería"
        customLabel="¿Otra paquetería?"
        customPlaceholder="Escribe el nombre"
      />

      <Text style={styles.label}>Descripción del paquete</Text>
      <View style={styles.typeRow} accessibilityRole="radiogroup" accessibilityLabel="Descripción del paquete">
        {PACKAGE_TYPES.map((t) => {
          const on = packageType === t.id;
          return (
            <TouchableOpacity
              key={t.id}
              style={[styles.typeOption, on && styles.typeOptionOn]}
              onPress={() => { setPackageType(t.id); if (t.id !== 'OTRO') setPackageDescription(''); }}
              activeOpacity={0.7}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              accessibilityLabel={t.label}
            >
              <Feather name={t.icon} size={22} color={on ? colors.white : colors.gray500} />
              <Text style={[styles.typeText, on && styles.typeTextOn]}>{t.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {packageType === 'OTRO' && (
        <TextInput
          style={[styles.input, { marginTop: spacing.sm }]}
          value={packageDescription}
          onChangeText={setPackageDescription}
          placeholder="¿Qué es? Ej. tubo, caja de vino"
          placeholderTextColor={colors.gray400}
          maxLength={60}
          autoFocus
          returnKeyType="done"
          accessibilityLabel="Describe el paquete"
        />
      )}

      {/* Submit */}
      <TouchableOpacity
        style={[styles.primaryButton, (!(photoKey || photoUri) || ocrLoading || submitting) && styles.disabled]}
        onPress={handleSubmit}
        disabled={!(photoKey || photoUri) || ocrLoading || submitting}
        activeOpacity={0.8}
      >
        {submitting
          ? <ActivityIndicator color={colors.white} />
          : <Text style={styles.primaryButtonText}>Registrar paquete</Text>}
      </TouchableOpacity>
    </KeyboardAwareScrollView>
  );
}

function SectionHeader({ number, title }: { number: string; title: string }) {
  return (
    <View style={styles.sectionHeader}>
      <View style={styles.sectionNumber}>
        <Text style={styles.sectionNumberText}>{number}</Text>
      </View>
      <Text style={styles.sectionTitle}>{title}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray50 },
  content: { padding: spacing.md, paddingBottom: 140 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.lg, marginBottom: spacing.sm },
  sectionNumber: {
    width: 24, height: 24, borderRadius: radius.full,
    backgroundColor: colors.primary, justifyContent: 'center', alignItems: 'center',
    marginRight: spacing.sm,
  },
  sectionNumberText: { color: colors.white, fontSize: fontSize.xs, fontWeight: '700' },
  sectionTitle: { fontSize: fontSize.md, fontWeight: '600', color: colors.gray800 },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginBottom: 6, marginTop: spacing.sm },
  helperText: { fontSize: fontSize.xs, color: colors.gray400, marginTop: 6 },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1, borderColor: colors.gray200,
    borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: 12,
    fontSize: fontSize.base, color: colors.gray900,
  },
  offlineNote: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'flex-start',
    backgroundColor: colors.gray100,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  offlineNoteText: { flex: 1, fontSize: fontSize.sm, color: colors.gray700, lineHeight: 19 },
  missingNote: {
    flexDirection: 'row', gap: spacing.sm, alignItems: 'center',
    backgroundColor: colors.gray100, borderRadius: radius.md,
    paddingHorizontal: spacing.md, paddingVertical: 10, marginTop: spacing.sm,
  },
  missingText: { flex: 1, fontSize: fontSize.sm, color: colors.gray700 },
  errorText: { fontSize: fontSize.sm, color: colors.error, marginTop: 6 },
  typeRow: { flexDirection: 'row', gap: spacing.sm },
  typeOption: {
    flex: 1, minHeight: 72, alignItems: 'center', justifyContent: 'center', gap: 6,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.gray200, backgroundColor: colors.white,
  },
  typeOptionOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  typeText: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700 },
  typeTextOn: { color: colors.white },
  dropdownHint: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, padding: spacing.md, paddingBottom: 4 },
  dropdown: {
    backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray200,
    borderRadius: radius.md, marginTop: spacing.xs, overflow: 'hidden',
  },
  dropdownItem: {
    padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.gray100,
  },
  dropdownName: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray900 },
  dropdownUnit: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  selectedCard: {
    backgroundColor: colors.primaryLight, borderRadius: radius.md,
    padding: spacing.md, marginTop: spacing.sm,
  },
  selectedName: { fontSize: fontSize.base, fontWeight: '600', color: colors.primaryDark },
  selectedUnit: { fontSize: fontSize.sm, color: colors.primaryDark, opacity: 0.8, marginTop: 2 },
  photoPlaceholder: {
    backgroundColor: colors.white, borderWidth: 2, borderColor: colors.gray200,
    borderStyle: 'dashed', borderRadius: radius.md,
    paddingVertical: spacing.xl, alignItems: 'center',
  },
  photoIcon: { fontSize: 36, marginBottom: spacing.sm },
  photoText: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700 },
  photoSubtext: { fontSize: fontSize.sm, color: colors.gray400, marginTop: 4 },
  photoContainer: { borderRadius: radius.md, overflow: 'hidden', position: 'relative' },
  photo: { width: '100%', height: 200 },
  ocrOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center', alignItems: 'center', gap: spacing.sm,
  },
  ocrOverlayText: { color: colors.white, fontSize: fontSize.base },
  retakeButton: {
    position: 'absolute', bottom: 8, right: 8,
    backgroundColor: colors.white, borderRadius: radius.sm,
    paddingHorizontal: 10, paddingVertical: 5,
  },
  retakeText: { fontSize: fontSize.xs, color: colors.gray700, fontWeight: '600' },
  primaryButton: {
    backgroundColor: colors.primary, borderRadius: radius.md,
    paddingVertical: 14, alignItems: 'center', marginTop: spacing.xl,
  },
  primaryButtonText: { color: colors.white, fontSize: fontSize.md, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  trackRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'stretch' },
  scanBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, minHeight: 48,
    borderRadius: radius.md, backgroundColor: colors.primary,
  },
  scanBtnText: { color: colors.white, fontWeight: '700', fontSize: fontSize.sm },
});
