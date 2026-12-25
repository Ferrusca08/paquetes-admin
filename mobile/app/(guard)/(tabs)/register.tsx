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
import { router, useLocalSearchParams } from 'expo-router';
import { PageHeader, KeyboardAwareScrollView, PressableScale, haptic } from '../../../components/ui';
import { ACTION_BAR_SPACE, ActionBar, Done, More, type DoneInfo } from '../../../components/flow';
import { DictationCard } from '../../../components/DictationCard';
import { SelectField } from '../../../components/SelectField';
import { useOffline, isOnline, enqueueRegister, cacheGet, cacheSet } from '../../../lib/offline';
import { colors, fonts, spacing, fontSize, radius } from '../../../lib/theme';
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

  // Datos del paquete
  const [trackingNumber, setTrackingNumber] = useState(''); // número de guía
  const [recipientName, setRecipientName] = useState(''); // como dice la etiqueta
  const [carrier, setCarrier] = useState(''); // paquetería
  const [packageType, setPackageType] = useState('CAJA'); // CAJA | SOBRE | BOLSA | OTRO (most are boxes)
  const [packageDescription, setPackageDescription] = useState(''); // solo si es "Otro"

  const [submitting, setSubmitting] = useState(false);

  // The screen asks one thing at a time: first the label (photo, voice or by
  // hand), then a review where everything read is already filled in.
  const [byHand, setByHand] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [editDest, setEditDest] = useState(false);
  const [done, setDone] = useState<DoneInfo | null>(null);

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
    // Offline: keep the photo on the phone; it is uploaded when the record syncs.
    if (!isOnline()) {
      setPhotoKey(null);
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

      // Auto-fill package fields from OCR (dictated values win).
      const d = dictated.current;
      if (ocr.suggestedCarrier && !d.carrier) setCarrier(ocr.suggestedCarrier);
      if (ocr.suggestedTrackingNumber && !d.tracking) setTrackingNumber(ocr.suggestedTrackingNumber);
      if (ocr.suggestedName && !d.recipient) setRecipientName(ocr.suggestedName);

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
          } else if (result === 'ambiguous') {
            Alert.alert('Confirma el departamento', 'La etiqueta no es clara. Elige el departamento correcto de la lista.');
          }
        }
      }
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

  // "Llegó un paquete" on the home screen opens the camera right away.
  const params = useLocalSearchParams<{ camera?: string }>();
  useEffect(() => {
    if (params.camera !== '1') return;
    router.setParams({ camera: undefined as any });
    if (!photoUri && !byHand) pickPhoto();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.camera]);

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

      setVoiceOpen(false);
      setByHand(true);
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
        finish({
          tone: 'offline',
          title: 'Guardado en el teléfono',
          text: `${deptLabel(selectedResident)}. Se enviará solo y le avisaremos cuando vuelva la señal.`,
        });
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

      finish({
        title: `Listo, ya le avisamos a ${pkg.residentName.split(' ')[0]}`,
        text: `${deptLabel(selectedResident)}. Guarda el paquete en caseta.`,
      });
    } catch (e) {
      Alert.alert('Error', 'No se pudo registrar el paquete. Intenta de nuevo.');
    } finally {
      setSubmitting(false);
    }
  };

  const finish = (info: DoneInfo) => {
    resetForm();
    setDone({
      ...info,
      next: { label: 'Registrar otro paquete', icon: 'camera', onPress: pickPhoto },
      close: { label: 'Terminar', onPress: () => router.navigate('/(guard)/(tabs)') },
    });
  };

  const resetForm = () => {
    setByHand(false);
    setEditDest(false);
    setTower('');
    setUnit('');
    setSelectedResident(null);
    setResidents([]);
    setPhotoUri(null);
    setPhotoKey(null);
    setCarrier('');
    setTrackingNumber('');
    setRecipientName('');
    setPackageType('CAJA');
    setPackageDescription('');
    dictated.current = { carrier: false, tracking: false, recipient: false, resident: false };
  };

  // ─── Render ───────────────────────────────────────────────

  const hasPhoto = !!(photoKey || photoUri);
  const started = hasPhoto || byHand;

  // Step 1: get the label in, whichever way is easier.
  if (!started) {
    return (
      <View style={styles.container}>
        <KeyboardAwareScrollView contentContainerStyle={[styles.content, !online && { paddingTop: 56 }]}>
          <PageHeader flush title="Llegó un paquete" subtitle={online ? 'Toma foto de la etiqueta y la app llena los datos.' : 'Sin internet: toma la foto y escribe los datos. Se envía solo al volver la señal.'} />
          <PressableScale onPress={pickPhoto} hapticKind="medium" scaleTo={0.985} style={styles.cam} accessibilityRole="button" accessibilityLabel="Tomar foto de la etiqueta">
            <View style={[styles.corner, styles.c1]} /><View style={[styles.corner, styles.c2]} /><View style={[styles.corner, styles.c3]} /><View style={[styles.corner, styles.c4]} />
            <View style={styles.camBtn}><Feather name="camera" size={40} color={colors.white} /></View>
            <Text style={styles.camText}>Tomar foto de la etiqueta</Text>
          </PressableScale>

          <View style={styles.altRow}>
            {online ? (
              <View style={{ flex: 1 }}><PressableScale onPress={() => setVoiceOpen((v) => !v)} style={[styles.alt, voiceOpen && styles.altOn]} accessibilityRole="button" accessibilityState={{ expanded: voiceOpen }}>
                <Feather name="mic" size={22} color={colors.primary} />
                <Text style={styles.altText}>Dictar</Text>
              </PressableScale></View>
            ) : null}
            <View style={{ flex: 1 }}><PressableScale onPress={() => { haptic('select'); setByHand(true); setEditDest(true); }} style={styles.alt} accessibilityRole="button">
              <Feather name="edit-3" size={22} color={colors.primary} />
              <Text style={styles.altText}>Escribir</Text>
            </PressableScale></View>
          </View>
          {voiceOpen && online ? <View style={{ marginTop: spacing.md }}><DictationCard onSubmit={handleDictation} busy={dictating} /></View> : null}
        </KeyboardAwareScrollView>
        <Done info={done} onClose={() => setDone(null)} />
      </View>
    );
  }

  // Step 2: review. Only what is missing asks for attention.
  const firstName = selectedResident?.fullName.split(' ')[0];
  const missingNow = ocrLoading || submitting
    ? null
    : !selectedResident
      ? 'Falta elegir el departamento'
      : !hasPhoto
        ? 'Falta la foto de la etiqueta'
        : !trackingNumber.trim()
          ? 'Falta el número de guía'
          : packageType === 'OTRO' && !packageDescription.trim()
            ? 'Escribe qué es el paquete'
            : null;
  const askDest = !selectedResident || editDest;

  return (
    <View style={styles.container}>
      <KeyboardAwareScrollView ref={scrollRef} contentContainerStyle={[styles.content, { paddingBottom: 140 + ACTION_BAR_SPACE }, !online && { paddingTop: 56 }]}>
        <PageHeader
          flush
          title={ocrLoading ? 'Leyendo…' : 'Revisa y listo'}
          right={
            <PressableScale onPress={resetForm} style={styles.restart} accessibilityRole="button" accessibilityLabel="Empezar de nuevo">
              <Text style={styles.restartText}>Cancelar</Text>
            </PressableScale>
          }
        />

        {photoUri ? (
          <View style={styles.photoContainer}>
            <Image source={{ uri: photoUri }} style={styles.photo} resizeMode="cover" />
            {ocrLoading ? (
              <View style={styles.ocrOverlay}>
                <ActivityIndicator color={colors.white} size="large" />
                <Text style={styles.ocrOverlayText}>Buscando al vecino…</Text>
              </View>
            ) : (
              <TouchableOpacity style={styles.retakeButton} onPress={pickPhoto} accessibilityRole="button">
                <Feather name="camera" size={15} color={colors.ink} />
                <Text style={styles.retakeText}>Otra foto</Text>
              </TouchableOpacity>
            )}
          </View>
        ) : (
          <TouchableOpacity style={styles.photoPlaceholder} onPress={pickPhoto} activeOpacity={0.7} accessibilityRole="button">
            <Feather name="camera" size={24} color={colors.primary} />
            <Text style={styles.photoText}>Tomar foto de la etiqueta</Text>
          </TouchableOpacity>
        )}

        {ocrLoading ? null : (
          <>
            {/* Who it is for: the one thing worth checking */}
            {selectedResident && !editDest ? (
              <View style={styles.dest}>
                <View style={styles.destIcon}><Feather name="check" size={26} color={colors.white} /></View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.destUnit}>{deptLabel(selectedResident)}</Text>
                  <Text style={styles.destName}>{selectedResident.fullName}</Text>
                  {!!selectedResident.householdNames?.length && (
                    <Text style={styles.destAlso} numberOfLines={2}>También viven: {selectedResident.householdNames.join(', ')}</Text>
                  )}
                </View>
                <TouchableOpacity onPress={() => setEditDest(true)} style={styles.change} accessibilityRole="button" accessibilityLabel="Cambiar departamento">
                  <Text style={styles.changeText}>Cambiar</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            {askDest ? (
              <View style={styles.block}>
                <Text style={styles.blockTitle}>¿Para qué departamento es?</Text>
                {residents.length > 0 && !selectedResident ? (
                  <View style={styles.dropdown}>
                    {residents.map((r) => (
                      <TouchableOpacity key={r.id} style={styles.dropdownItem} onPress={() => { selectResident(r); setEditDest(false); }} accessibilityRole="button">
                        <Text style={styles.dropdownName}>{deptLabel(r)}</Text>
                        <Text style={styles.dropdownUnit}>{r.fullName}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ) : null}
                <View style={styles.destRow}>
                  <View style={{ flex: 1.3 }}>
                    <Text style={styles.label}>Torre</Text>
                    <SelectField
                      value={tower}
                      options={towers}
                      onChange={(t) => { setTower(t); setSelectedResident(null); setResidents([]); dictated.current.resident = false; }}
                      title="Elige la torre"
                      placeholder="Elegir"
                      accessibilityLabel="Torre"
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>Depto</Text>
                    <TextInput
                      style={styles.input}
                      value={unit}
                      onChangeText={(t) => { setUnit(t.toUpperCase()); setSelectedResident(null); setResidents([]); dictated.current.resident = false; }}
                      onBlur={() => { if (unitResidents.length) setEditDest(false); }}
                      placeholder="1003"
                      keyboardType="number-pad"
                      placeholderTextColor={colors.gray400}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      accessibilityLabel="Departamento"
                    />
                  </View>
                </View>
                {selectedResident ? (
                  <Text style={styles.okText}>Le avisaremos a {selectedResident.fullName}.</Text>
                ) : !!tower && !!unit.trim() && unitResidents.length === 0 && allResidents.length > 0 ? (
                  <Text style={styles.errorText}>Nadie registrado en {tower} {unit}. Revisa el número.</Text>
                ) : null}
              </View>
            ) : null}

            <View style={styles.block}>
              <Text style={styles.blockTitle}>¿Qué es?</Text>
              <View style={styles.typeRow} accessibilityRole="radiogroup" accessibilityLabel="Tipo de paquete">
                {PACKAGE_TYPES.map((t) => {
                  const on = packageType === t.id;
                  return (
                    <TouchableOpacity
                      key={t.id}
                      style={[styles.typeOption, on && styles.typeOptionOn]}
                      onPress={() => { haptic('select'); setPackageType(t.id); if (t.id !== 'OTRO') setPackageDescription(''); }}
                      activeOpacity={0.7}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: on }}
                      accessibilityLabel={t.label}
                    >
                      <Feather name={t.icon} size={24} color={on ? colors.white : colors.gray500} />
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
                  placeholder="Ej. tubo, caja de vino"
                  placeholderTextColor={colors.gray400}
                  maxLength={60}
                  autoFocus
                  returnKeyType="done"
                  accessibilityLabel="Describe el paquete"
                />
              )}
            </View>

            {/* Read from the label: folded unless something is missing */}
            <View style={{ marginTop: spacing.md }}>
              <More
                title="Datos de la guía"
                summary={[carrier, trackingNumber, recipientName && recipientName !== selectedResident?.fullName ? `Para ${recipientName}` : ''].filter(Boolean).join(' · ') || 'Paquetería y número de guía'}
                open={!trackingNumber.trim()}
              >
                <View>
                  <Text style={styles.label}>Número de guía</Text>
                  <View style={styles.trackRow}>
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={trackingNumber}
                      onChangeText={(t) => setTrackingNumber(t.toUpperCase())}
                      placeholder="Escríbelo o escanéalo"
                      placeholderTextColor={colors.gray400}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      accessibilityLabel="Número de guía"
                    />
                    <TouchableOpacity style={styles.scanBtn} onPress={openBarcode} activeOpacity={0.8} accessibilityRole="button" accessibilityLabel="Leer la guía con el código de barras">
                      <Feather name="maximize" size={20} color={colors.primaryDark} />
                    </TouchableOpacity>
                  </View>
                </View>
                <View>
                  <Text style={styles.label}>Paquetería</Text>
                  <SelectField
                    value={carrier}
                    options={COMMON_CARRIERS}
                    onChange={setCarrier}
                    title="Elige la paquetería"
                    placeholder="Elegir"
                    accessibilityLabel="Paquetería"
                    customLabel="¿Otra paquetería?"
                    customPlaceholder="Escribe el nombre"
                  />
                </View>
                <View>
                  <Text style={styles.label}>Nombre en la etiqueta</Text>
                  <TextInput
                    style={styles.input}
                    value={recipientName}
                    onChangeText={setRecipientName}
                    placeholder="Como viene escrito"
                    placeholderTextColor={colors.gray400}
                    autoCapitalize="words"
                    accessibilityLabel="Nombre en la etiqueta"
                  />
                </View>
              </More>
            </View>
          </>
        )}
      </KeyboardAwareScrollView>

      <ActionBar
        title={firstName ? (online ? `Registrar y avisar a ${firstName}` : 'Guardar paquete') : 'Registrar paquete'}
        icon="check"
        onPress={handleSubmit}
        loading={submitting}
        disabled={ocrLoading}
        missing={missingNow}
      />
      <QrScannerModal
        visible={barcodeOpen}
        title="Apunta al código de barras de la guía"
        barcodeTypes={LABEL_BARCODES}
        collectMs={1200}
        onCollect={onBarcodes}
        onClose={() => setBarcodeOpen(false)}
        wide
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, paddingBottom: 140 },

  cam: {
    marginTop: spacing.md, height: 300, borderRadius: 28, backgroundColor: colors.ink,
    alignItems: 'center', justifyContent: 'center', gap: 20,
  },
  camBtn: { width: 96, height: 96, borderRadius: 48, backgroundColor: colors.primary, borderWidth: 5, borderColor: 'rgba(255,255,255,0.9)', alignItems: 'center', justifyContent: 'center' },
  camText: { fontFamily: fonts.displayBold, fontSize: 19, color: colors.white },
  corner: { position: 'absolute', width: 40, height: 40, borderColor: 'rgba(255,255,255,0.55)' },
  c1: { left: 24, top: 24, borderLeftWidth: 4, borderTopWidth: 4, borderTopLeftRadius: 14 },
  c2: { right: 24, top: 24, borderRightWidth: 4, borderTopWidth: 4, borderTopRightRadius: 14 },
  c3: { left: 24, bottom: 24, borderLeftWidth: 4, borderBottomWidth: 4, borderBottomLeftRadius: 14 },
  c4: { right: 24, bottom: 24, borderRightWidth: 4, borderBottomWidth: 4, borderBottomRightRadius: 14 },
  altRow: { flexDirection: 'row', gap: 10, marginTop: spacing.md },
  alt: { minHeight: 64, borderRadius: radius.lg, backgroundColor: colors.white, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, borderWidth: 1.5, borderColor: colors.white },
  altOn: { borderColor: colors.primary },
  altText: { fontSize: 16, fontWeight: '700', color: colors.text },

  restart: { minHeight: 44, paddingHorizontal: 8, justifyContent: 'center' },
  restartText: { fontSize: fontSize.base, fontWeight: '600', color: colors.primary },
  photoContainer: { borderRadius: radius.lg, overflow: 'hidden', marginTop: spacing.sm },
  photo: { width: '100%', height: 168 },
  ocrOverlay: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(11,37,69,0.72)', justifyContent: 'center', alignItems: 'center', gap: spacing.md },
  ocrOverlayText: { color: colors.white, fontSize: fontSize.md, fontWeight: '700' },
  retakeButton: { position: 'absolute', bottom: 10, right: 10, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: 'rgba(255,255,255,0.94)', borderRadius: radius.md, paddingHorizontal: 14 },
  retakeText: { fontSize: fontSize.sm + 1, color: colors.ink, fontWeight: '700' },
  photoPlaceholder: { flexDirection: 'row', gap: 10, minHeight: 76, marginTop: spacing.sm, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.white, borderRadius: radius.lg, borderWidth: 2, borderColor: colors.primary, borderStyle: 'dashed' },
  photoText: { fontSize: 16, fontWeight: '700', color: colors.primaryDark },

  dest: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: spacing.md, padding: 16, borderRadius: 24, backgroundColor: colors.successLight },
  destIcon: { width: 48, height: 48, borderRadius: 24, backgroundColor: colors.success, alignItems: 'center', justifyContent: 'center' },
  destUnit: { fontFamily: fonts.display, fontSize: 21, lineHeight: 26, color: colors.ink, letterSpacing: -0.3 },
  destName: { fontSize: 16, color: '#1C4B33', marginTop: 1 },
  destAlso: { fontSize: fontSize.sm, color: '#1C4B33', marginTop: 4 },
  change: { minHeight: 44, justifyContent: 'center', paddingLeft: 6 },
  changeText: { fontSize: fontSize.base, fontWeight: '700', color: '#0B6B36' },
  block: { marginTop: spacing.md, padding: 16, borderRadius: 24, backgroundColor: colors.white },
  blockTitle: { fontFamily: fonts.displayBold, fontSize: 18, color: colors.text, marginBottom: 12 },
  destRow: { flexDirection: 'row', gap: 10 },
  okText: { fontSize: fontSize.base, color: '#0B6B36', fontWeight: '600', marginTop: 12 },
  errorText: { fontSize: fontSize.base, color: '#C4262B', marginTop: 12 },
  label: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray600, marginBottom: 6 },
  input: { backgroundColor: colors.white, borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: spacing.md, minHeight: 52, fontSize: 17, color: colors.gray900 },
  dropdown: { gap: 8, marginBottom: spacing.md },
  dropdownItem: { minHeight: 60, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.primary, backgroundColor: colors.primaryLight },
  dropdownName: { fontSize: 17, fontWeight: '700', color: colors.ink },
  dropdownUnit: { fontSize: fontSize.sm + 1, color: colors.gray600, marginTop: 1 },
  typeRow: { flexDirection: 'row', gap: 8 },
  typeOption: { flex: 1, minHeight: 76, alignItems: 'center', justifyContent: 'center', gap: 6, borderRadius: radius.md, backgroundColor: colors.gray50 },
  typeOptionOn: { backgroundColor: colors.primary },
  typeText: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray700 },
  typeTextOn: { color: colors.white },
  trackRow: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  scanBtn: { width: 56, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, backgroundColor: colors.primaryLight },
});
