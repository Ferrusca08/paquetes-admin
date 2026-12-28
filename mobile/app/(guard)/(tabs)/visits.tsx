import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useLocalSearchParams, router } from 'expo-router';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  ActivityIndicator,
  Image,
  Modal,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { Feather } from '@expo/vector-icons';
import QRCode from 'react-native-qrcode-svg';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import {
  searchResidents,
  getUploadUrl,
  processLabel,
  checkInVisit,
  checkOutVisit,
  verifyVisitPass,
  redeemVisitPass,
  admitGroupPass,
  listExpectedVisits,
  createVisitPass,
} from '../../../lib/graphql/operations';
import { PageHeader, KeyboardAwareScrollView, Button, Chip, Field, PressableScale, useSheetKeyboard } from '../../../components/ui';
import { BigAction } from '../../../components/flow';
import { useFocusEffect } from 'expo-router';
import { uploadToS3 } from '../../../lib/upload';
import { SelectField } from '../../../components/SelectField';
import { cacheGet, cacheSet, isOnline, enqueueVisit, uuid, useOffline } from '../../../lib/offline';
import {
  type Pass,
  type PassState,
  localPassState,
  findCachedPass,
  markCachedUse,
  refreshPassCache,
  cachedExpected,
  scheduleLabel,
} from '../../../lib/passes';
import { hasWhatsApp, openWhatsApp, visitMessage } from '../../../lib/whatsapp';
import { colors, fonts, spacing, fontSize, radius } from '../../../lib/theme';
import { fetchAllResidents, unitKeyboard } from '../../../lib/residents';

const BADGE_BASE_URL =
  process.env.EXPO_PUBLIC_BADGE_BASE_URL ??
  'https://ferrusca08.github.io/paquetes-admin/badge.html';

type Resident = {
  id: string;
  fullName: string;
  towerName?: string;
  unitNumber?: string;
  towerId: string;
  unitId: string;
  phone?: string | null;
  householdNames?: string[] | null;
};

const normTxt = (s?: string | null) =>
  (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

type Badge = {
  visitorName: string;
  towerName?: string;
  unitNumber?: string;
  badgeToken: string;
  /** false → nobody in the unit has the app: confirm by intercom. */
  residentNotified?: boolean | null;
  /** Entered with a pre-authorized pass (no intercom confirmation needed). */
  viaPass?: boolean;
  /** Who to ask by WhatsApp when nobody in the unit has the app. */
  hostName?: string | null;
  hostPhone?: string | null;
  /** Recorded without connection: queued, the visitor's badge page works after sync. */
  offline?: boolean;
};

/** A pass on screen; `offline` = validated against the phone's copy. */
type ScannedPass = Pass & { offline?: boolean };

const isNetErr = (e: any) => {
  const msg = String(e?.errors?.[0]?.message ?? e?.message ?? e ?? '');
  return !e?.errors?.length || /network|fetch|timeout|connection|offline/i.test(msg);
};

const localYmd = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const PASS_STATE_UI: Record<PassState, { label: string; color: string; bg: string; reason?: string }> = {
  VALID: { label: 'Pase válido', color: colors.success, bg: colors.successLight },
  NOT_YET: { label: 'Aún no es válido', color: colors.warning, bg: colors.warningLight, reason: 'La fecha de inicio todavía no llega.' },
  USED_UP: { label: 'Ya utilizado', color: colors.gray600, bg: colors.gray100, reason: 'Este pase ya se usó.' },
  EXPIRED: { label: 'Vencido', color: colors.gray600, bg: colors.gray100, reason: 'La vigencia del pase terminó.' },
  REVOKED: { label: 'Cancelado', color: colors.error, bg: colors.errorLight, reason: 'El residente canceló este pase.' },
  OFF_SCHEDULE: { label: 'Fuera de horario', color: colors.warning, bg: colors.warningLight, reason: 'Hoy no es su día o no es su horario.' },
};

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const fmtYmd = (s: string) => {
  const [, m, d] = s.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
};

/** A resident pass QR is either "PASS:<token>" (pase.html) or the pase.html link. */
function parsePassToken(data: string): string | null {
  const t = data.trim();
  if (t.startsWith('PASS:')) return t.slice(5);
  if (/pase\.html#/.test(t)) return t.split('#').pop() || null;
  return null;
}

const client = generateClient();

export default function VisitsScreen() {
  const { user } = useAuth();
  const { online } = useOffline();

  // Step 1 — ID photo + OCR
  // The ID form stays out of the way until someone arrives without a QR.
  const [manual, setManual] = useState(false);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [visitorName, setVisitorName] = useState('');
  const [nameCandidates, setNameCandidates] = useState<string[]>([]);

  // Step 2 — destination: Torre (dropdown) + Departamento + residente (opcional)
  const [tower, setTower] = useState('');
  const [unit, setUnit] = useState('');
  const [hostName, setHostName] = useState('');
  const [allResidents, setAllResidents] = useState<Resident[]>([]);

  // Badge result
  const [submitting, setSubmitting] = useState(false);
  const [badge, setBadge] = useState<Badge | null>(null);

  // Check-out scanner
  const [scannerOpen, setScannerOpen] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [checkingOut, setCheckingOut] = useState(false);
  // Resident pass scanned at the entrance, awaiting the guard's confirmation
  const [scannedPass, setScannedPass] = useState<ScannedPass | null>(null);
  const [admitting, setAdmitting] = useState(false);
  // Group (event) pass: people entering with this scan + optional name.
  const [groupCount, setGroupCount] = useState(1);
  const [groupGuest, setGroupGuest] = useState('');
  const [groupDone, setGroupDone] = useState<string | null>(null);
  // Synchronous lock: onBarcodeScanned fires many times/sec; state guards lag.
  const scannedRef = useRef(false);
  // True while the name field still holds the untouched OCR auto-guess.
  const autoFilledRef = useRef(false);

  // Expected visits (valid passes today) + phone pass for residents without the app
  const [expected, setExpected] = useState<ScannedPass[]>([]);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [pQuery, setPQuery] = useState('');
  const [pResults, setPResults] = useState<Resident[]>([]);
  const [pResident, setPResident] = useState<Resident | null>(null);
  const [pVisitor, setPVisitor] = useState('');
  const [pDays, setPDays] = useState<'today' | 'tomorrow' | 'both'>('today');
  const [pUnlimited, setPUnlimited] = useState(false);
  const [pNotes, setPNotes] = useState('');
  const [pSaving, setPSaving] = useState(false);
  const sheetKb = useSheetKeyboard();

  const loadExpected = useCallback(async () => {
    const b = user?.buildingId;
    if (!b) return;
    if (isOnline()) {
      try {
        const r = (await client.graphql({ query: listExpectedVisits, variables: { buildingId: b } })) as {
          data: { listExpectedVisits: Pass[] };
        };
        setExpected(r.data.listExpectedVisits);
        refreshPassCache(b); // keep the offline copy fresh
        return;
      } catch {
        // fall back to the phone's copy
      }
    }
    setExpected(await cachedExpected(b));
  }, [user?.buildingId]);

  useFocusEffect(useCallback(() => { loadExpected(); }, [loadExpected, online]));

  const searchPhoneResident = async () => {
    if (!user?.buildingId || pQuery.trim().length < 1) return;
    try {
      const r = (await client.graphql({
        query: searchResidents,
        variables: { buildingId: user.buildingId, query: pQuery.trim(), limit: 10 },
      })) as { data: { searchResidents: { items: Resident[] } } };
      setPResults(r.data.searchResidents.items);
    } catch {
      Alert.alert('Error', 'No se pudo buscar al residente');
    }
  };

  const resetPhone = () => {
    setPhoneOpen(false);
    setPQuery('');
    setPResults([]);
    setPResident(null);
    setPVisitor('');
    setPDays('today');
    setPUnlimited(false);
    setPNotes('');
  };

  const savePhonePass = async () => {
    if (!user?.buildingId || !pResident || !pVisitor.trim()) return;
    setPSaving(true);
    try {
      await client.graphql({
        query: createVisitPass,
        variables: {
          input: {
            buildingId: user.buildingId,
            residentId: pResident.id,
            visitorName: pVisitor.trim(),
            validFrom: pDays === 'tomorrow' ? localYmd(1) : localYmd(0),
            validUntil: pDays === 'today' ? localYmd(0) : localYmd(1),
            maxUses: pUnlimited ? null : 1,
            notes: pNotes.trim() || 'Autorizado por teléfono / interfón',
          },
        },
      });
      Alert.alert('Visita esperada', `${pVisitor.trim()} quedó autorizado para ${pResident.fullName}. Aparece en "Visitas esperadas".`);
      resetPhone();
      loadExpected();
    } catch (e) {
      const msg = (e as { errors?: { message: string }[] })?.errors?.[0]?.message;
      Alert.alert('No se pudo crear el pase', msg ?? 'Intenta de nuevo.');
    } finally {
      setPSaving(false);
    }
  };

  // ─── Destination department ────────────────────────────────

  // Every resident of the building (cached for offline use) → towers + units.
  useEffect(() => {
    const building = user?.buildingId;
    if (!building) return;
    const key = `residents_${building}`;
    (async () => {
      const cached = (await cacheGet<Resident[]>(key))?.data;
      if (cached?.length) setAllResidents(cached);
      if (!isOnline()) return;
      try {
        const items = await fetchAllResidents<Resident>(building);
        setAllResidents(items);
        cacheSet(key, items);
      } catch {
        // keep the cached copy
      }
    })();
  }, [user?.buildingId, online]);

  const towers = useMemo(
    () => [...new Set(allResidents.map((r) => r.towerName).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b)),
    [allResidents],
  );

  const unitResidents = useMemo(
    () => (tower && unit.trim() ? allResidents.filter((r) => normTxt(r.towerName) === normTxt(tower) && normTxt(r.unitNumber) === normTxt(unit)) : []),
    [allResidents, tower, unit],
  );

  // Who gets the visit notice: the resident whose name matches what the visitor
  // said (also people who live with them), else the unit's titular.
  const hostMatch = useMemo(() => {
    const q = normTxt(hostName);
    if (!q) return null;
    const words = q.split(' ').filter((w) => w.length > 2);
    let best: { r: Resident; hits: number } | null = null;
    for (const r of unitResidents) {
      for (const n of [r.fullName, ...(r.householdNames ?? [])]) {
        const nn = normTxt(n);
        const hits = words.filter((w) => nn.includes(w)).length;
        if (hits > 0 && (!best || hits > best.hits)) best = { r, hits };
      }
    }
    return best?.r ?? null;
  }, [hostName, unitResidents]);

  const selected: Resident | null = hostMatch ?? unitResidents[0] ?? null;

  // ─── ID photo & OCR ────────────────────────────────────────

  const pickPhoto = async () => {
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Permiso requerido', 'Necesitamos la cámara para fotografiar la identificación.');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ quality: 0.8, allowsEditing: false });
    if (result.canceled || !result.assets[0]) return;
    const uri = result.assets[0].uri;
    setPhotoUri(uri);
    await uploadAndOcr(uri);
  };

  const uploadAndOcr = async (uri: string) => {
    if (!user?.buildingId) {
      Alert.alert('Sin edificio asignado', 'Tu usuario no tiene un edificio asignado.');
      return;
    }
    setOcrLoading(true);
    try {
      // 1 — presigned URL (purpose "id")
      const urlResult = await client.graphql({
        query: getUploadUrl,
        variables: {
          input: { buildingId: user.buildingId, fileExtension: 'jpg', purpose: 'id' },
        },
      });
      const { uploadUrl, key } = (urlResult as {
        data: { getUploadUrl: { uploadUrl: string; key: string } };
      }).data.getUploadUrl;

      // 2 — upload to S3
      await uploadToS3(uploadUrl, uri);

      // 3 — OCR (docType "id" → extracts name, then deletes the photo server-side)
      const ocrRes = await client.graphql({
        query: processLabel,
        variables: { input: { s3Key: key, docType: 'id' } },
      });
      const ocr = (ocrRes as {
        data: { processLabel: { suggestedName?: string; nameCandidates?: string[] } };
      }).data.processLabel;
      setNameCandidates(ocr.nameCandidates ?? []);
      if (ocr.suggestedName) {
        setVisitorName(ocr.suggestedName);
        autoFilledRef.current = true; // first chip tap will replace this guess
      } else if (!ocr.nameCandidates?.length) {
        Alert.alert('No se leyó el nombre', 'Intenta tomar la foto de nuevo o escríbelo manualmente.');
      }
    } catch {
      Alert.alert('No se leyó la identificación', 'Intenta tomar la foto de nuevo o escribe el nombre manualmente.');
    } finally {
      setOcrLoading(false);
    }
  };

  // ─── Generate badge (check-in) ─────────────────────────────

  const handleGenerate = async () => {
    if (!visitorName.trim()) {
      Alert.alert('Falta el nombre', 'Captura el nombre del visitante.');
      return;
    }
    if (!tower || !unit.trim()) {
      Alert.alert('Falta el departamento', 'Elige la torre y escribe el número de departamento.');
      return;
    }
    if (!selected) {
      Alert.alert('Departamento sin residentes', `No hay residentes registrados en ${tower} ${unit}. Revisa el número.`);
      return;
    }
    if (!user?.buildingId) return;

    setSubmitting(true);
    // Same ids online and in the queue, so a dropped connection never records the visit twice.
    const clientId = uuid();
    const badgeToken = uuid();
    const checkInOffline = async () => {
      await enqueueVisit({
        kind: 'VISIT_CHECKIN',
        input: {
          buildingId: user.buildingId!,
          visitorName: visitorName.trim(),
          towerId: selected.towerId,
          unitId: selected.unitId,
          residentId: selected.id,
          badgeToken,
        },
        label: `${visitorName.trim()} · ${[selected.towerName, selected.unitNumber].filter(Boolean).join(' ')}`,
      }, clientId);
      setBadge({
        visitorName: visitorName.trim(),
        towerName: selected.towerName,
        unitNumber: selected.unitNumber,
        badgeToken,
        residentNotified: false, // nobody can be notified offline: confirm by intercom
        hostName: selected.fullName,
        hostPhone: selected.phone,
        offline: true,
      });
    };
    if (!isOnline()) {
      try {
        await checkInOffline();
      } finally {
        setSubmitting(false);
      }
      return;
    }
    try {
      const result = await client.graphql({
        query: checkInVisit,
        variables: {
          input: {
            buildingId: user.buildingId,
            visitorName: visitorName.trim(),
            towerId: selected.towerId,
            unitId: selected.unitId,
            residentId: selected.id,
            clientId,
            badgeToken,
          },
        },
      });
      const v = (result as { data: { checkInVisit: Badge } }).data.checkInVisit;
      setBadge({ ...v, hostName: selected.fullName, hostPhone: selected.phone });
    } catch (e) {
      if (isNetErr(e)) await checkInOffline(); // connection dropped: don't lose the visit
      else Alert.alert('No se pudo generar el gafete', (e as { errors?: { message: string }[] })?.errors?.[0]?.message ?? 'Intenta de nuevo.');
    } finally {
      setSubmitting(false);
    }
  };

  // Build the name from detected fragments. The first tap after an OCR
  // auto-guess REPLACES it (the guess is often wrong / has extra text); further
  // taps append, so the guard taps the parts in order (apellidos + nombres).
  const addCandidate = (c: string) => {
    setVisitorName((prev) => {
      if (autoFilledRef.current) {
        autoFilledRef.current = false;
        return c;
      }
      return prev.trim().length ? `${prev.trim()} ${c}` : c;
    });
  };

  const resetForm = () => {
    setManual(false);
    setPhotoUri(null);
    setVisitorName('');
    setNameCandidates([]);
    autoFilledRef.current = false;
    setTower('');
    setUnit('');
    setHostName('');
    setBadge(null);
  };

  // ─── Check-out (scan visitor's QR) ─────────────────────────

  const openScanner = async () => {
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        Alert.alert('Permiso requerido', 'Necesitamos la cámara para escanear el código QR.');
        return;
      }
    }
    scannedRef.current = false; // arm the scanner
    setScannerOpen(true);
  };

  const onScan = async (data: string) => {
    // Synchronous lock — the camera fires this many times for the same QR.
    if (scannedRef.current) return;
    scannedRef.current = true;
    setScannerOpen(false);

    // Entrance: resident-issued visit pass
    const passToken = parsePassToken(data);
    if (passToken) {
      const fromCache = async () => {
        const c = user?.buildingId ? await findCachedPass(user.buildingId, passToken) : null;
        if (c) openPass({ ...c.pass, offline: true });
        else
          Alert.alert(
            'Sin conexión',
            'Este pase no está guardado en el teléfono (quizá se creó mientras no había señal). Regístralo como visita manual con su identificación.',
          );
      };
      if (!isOnline()) {
        await fromCache();
        return;
      }
      setCheckingOut(true);
      try {
        const r = (await client.graphql({ query: verifyVisitPass, variables: { token: passToken } })) as {
          data: { verifyVisitPass: ScannedPass };
        };
        openPass(r.data.verifyVisitPass);
      } catch (e) {
        if (isNetErr(e)) await fromCache();
        else Alert.alert('Pase no válido', 'No se encontró este pase o pertenece a otro edificio.');
      } finally {
        setCheckingOut(false);
      }
      return;
    }

    // A package pickup slip scanned here by mistake.
    if (data.trim().startsWith('PKGPICKUP:') || /retiro\.html#/.test(data)) {
      Alert.alert('Es una ficha de paquete', 'Escanéala en Entregar, en "Trae un QR".');
      return;
    }

    // Exit: visitor's badge
    // The QR encodes the badge URL (…#<token>) or the raw token.
    const token = data.includes('#') ? data.split('#').pop()! : data.trim();
    const checkOutOffline = async () => {
      await enqueueVisit({ kind: 'VISIT_CHECKOUT', input: { token }, label: 'Gafete de salida' });
      Alert.alert('Salida registrada sin conexión', 'Se enviará cuando vuelva la señal.');
    };
    if (!isOnline()) {
      await checkOutOffline();
      return;
    }
    setCheckingOut(true);
    try {
      const result = await client.graphql({
        query: checkOutVisit,
        variables: { token },
      });
      const v = (result as { data: { checkOutVisit: { visitorName: string } } })
        .data.checkOutVisit;
      Alert.alert('Visita finalizada', `${v.visitorName} salió del edificio.`);
    } catch (e) {
      if (isNetErr(e)) await checkOutOffline();
      else Alert.alert('Error', 'No se pudo finalizar la visita. QR inválido o ya finalizada.');
    } finally {
      setCheckingOut(false);
    }
  };

  const openPass = (p: ScannedPass) => {
    setGroupCount(1);
    setGroupGuest('');
    setGroupDone(null);
    setScannedPass(p);
  };

  const admitGroupOffline = async (p: ScannedPass, n: number, clientId = uuid()) => {
    if (localPassState(p) !== 'VALID') throw new Error('Este pase ya no es válido');
    if (p.maxUses != null && p.uses + n > p.maxUses) throw new Error(`Solo quedan ${Math.max(p.maxUses - p.uses, 0)} lugares en este pase`);
    await enqueueVisit({
      kind: 'GROUP_ADMIT',
      input: { token: p.passToken, guests: n, guestName: groupGuest.trim() || undefined },
      label: `${p.visitorName} · ${n} persona${n === 1 ? '' : 's'}`,
    }, clientId);
    if (user?.buildingId) await markCachedUse(user.buildingId, p.passToken, n);
    return { ...p, uses: p.uses + n };
  };

  const admitGroup = async () => {
    if (!scannedPass) return;
    setAdmitting(true);
    const n = groupCount;
    const done = (p: ScannedPass) => {
      setScannedPass(p);
      setGroupDone(`Entr${n === 1 ? 'ó 1 persona' : `aron ${n} personas`}${groupGuest.trim() ? ` · ${groupGuest.trim()}` : ''}${p.offline ? ' · sin conexión' : ''}`);
      setGroupCount(1);
      setGroupGuest('');
    };
    if (scannedPass.offline || !isOnline()) {
      try {
        done({ ...(await admitGroupOffline(scannedPass, n)), offline: true });
      } catch (e: any) {
        Alert.alert('No se pudo registrar la entrada', e?.message ?? 'Intenta de nuevo.');
      } finally {
        setAdmitting(false);
      }
      return;
    }
    const clientId = uuid();
    try {
      const r = (await client.graphql({
        query: admitGroupPass,
        variables: { clientId, token: scannedPass.passToken, guests: n, guestName: groupGuest.trim() || undefined },
      })) as { data: { admitGroupPass: ScannedPass } };
      const p = r.data.admitGroupPass;
      done({ ...scannedPass, ...p });
      loadExpected();
    } catch (e) {
      if (isNetErr(e)) {
        try {
          done({ ...(await admitGroupOffline(scannedPass, n, clientId)), offline: true });
        } catch (e2: any) {
          Alert.alert('No se pudo registrar la entrada', e2?.message ?? 'Intenta de nuevo.');
        }
      } else {
        const msg = (e as { errors?: { message: string }[] })?.errors?.[0]?.message;
        Alert.alert('No se pudo registrar la entrada', msg ?? 'Intenta de nuevo.');
      }
    } finally {
      setAdmitting(false);
    }
  };

  const admitPassOffline = async (p: ScannedPass, clientId = uuid(), badgeToken = uuid()) => {
    const st = localPassState(p);
    if (st !== 'VALID') {
      Alert.alert('No se pudo registrar la entrada', PASS_STATE_UI[st].reason ?? 'Este pase ya no es válido.');
      return;
    }
    await enqueueVisit({
      kind: 'VISIT_REDEEM',
      input: { token: p.passToken, badgeToken },
      label: `${p.visitorName} · ${[p.towerName, p.unitNumber].filter(Boolean).join(' ')}`,
    }, clientId);
    if (user?.buildingId) await markCachedUse(user.buildingId, p.passToken);
    setScannedPass(null);
    setBadge({ visitorName: p.visitorName, towerName: p.towerName ?? undefined, unitNumber: p.unitNumber ?? undefined, badgeToken, viaPass: true, offline: true });
    loadExpected();
  };

  const admitPass = async () => {
    if (!scannedPass) return;
    setAdmitting(true);
    if (scannedPass.offline || !isOnline()) {
      try {
        await admitPassOffline(scannedPass);
      } finally {
        setAdmitting(false);
      }
      return;
    }
    const clientId = uuid();
    const badgeToken = uuid();
    try {
      const r = (await client.graphql({ query: redeemVisitPass, variables: { token: scannedPass.passToken, clientId, badgeToken } })) as {
        data: { redeemVisitPass: Badge };
      };
      setScannedPass(null);
      setBadge({ ...r.data.redeemVisitPass, viaPass: true });
      loadExpected();
    } catch (e) {
      if (isNetErr(e)) await admitPassOffline(scannedPass, clientId, badgeToken);
      else {
        const msg = (e as { errors?: { message: string }[] })?.errors?.[0]?.message;
        Alert.alert('No se pudo registrar la entrada', msg ?? 'Intenta de nuevo.');
      }
    } finally {
      setAdmitting(false);
    }
  };

  // Deep link from the home shortcut: /(guard)/visits?scan=1 opens the scanner.
  const params = useLocalSearchParams<{ scan?: string; manual?: string }>();
  useEffect(() => {
    if (params.manual !== '1') return;
    router.setParams({ manual: undefined as any });
    setManual(true);
  }, [params.manual]);
  useEffect(() => {
    if (params.scan === '1') {
      router.setParams({ scan: undefined as any });
      openScanner();
    }
  }, [params.scan]);

  // ─── Render: badge result ──────────────────────────────────

  if (badge) {
    const badgeUrl = `${BADGE_BASE_URL}#${badge.badgeToken}`;
    return (
      <ScrollView style={styles.container} contentContainerStyle={[styles.content, styles.badgeCenter]}>
        <View style={styles.badgeCard}>
          <Text style={styles.badgeTitle}>Gafete generado</Text>
          <Text style={styles.badgeName}>{badge.visitorName}</Text>
          <Text style={styles.badgeDept}>
            {[badge.towerName, badge.unitNumber ? `Depto ${badge.unitNumber}` : '']
              .filter(Boolean)
              .join(' · ')}
          </Text>
          {badge.offline && (
            <View style={[styles.notifyBanner, { backgroundColor: colors.gray100 }]}>
              <Feather name="wifi-off" size={18} color={colors.gray700} />
              <Text style={styles.notifyText}>
                Sin conexión: la entrada quedó guardada y se envía al volver la señal. El gafete del visitante se abre hasta entonces; la salida la puedes escanear igual.
              </Text>
            </View>
          )}
          {badge.residentNotified === false && !(badge.offline && badge.viaPass) && (
            <View style={[styles.notifyBanner, badge.viaPass && { backgroundColor: colors.gray100 }]} accessibilityLiveRegion="polite">
              <Feather name={badge.viaPass ? 'info' : 'phone-call'} size={18} color={badge.viaPass ? colors.gray600 : colors.warning} />
              <Text style={styles.notifyText}>
                {badge.viaPass
                  ? 'El residente no usa la app y no recibió aviso de la llegada. El pase ya autoriza la entrada.'
                  : badge.offline
                    ? 'Sin conexión no se pudo avisar al residente: confirma por interfón o WhatsApp antes de dejarlo pasar.'
                    : 'Nadie en este departamento usa la app: confirma por interfón antes de dejarlo pasar.'}
              </Text>
            </View>
          )}
          {badge.residentNotified === false && !badge.viaPass && hasWhatsApp(badge.hostPhone) && (
            <TouchableOpacity
              style={styles.waButton}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel={`Preguntar por WhatsApp a ${badge.hostName ?? 'el residente'}`}
              onPress={() =>
                openWhatsApp(
                  badge.hostPhone,
                  visitMessage({
                    residentName: badge.hostName,
                    visitorName: badge.visitorName,
                    unitLabel: [badge.towerName, badge.unitNumber ? `Depto ${badge.unitNumber}` : ''].filter(Boolean).join(' · '),
                  }),
                )
              }
            >
              <Feather name="message-circle" size={18} color={colors.white} />
              <Text style={styles.waButtonText}>Preguntar por WhatsApp</Text>
            </TouchableOpacity>
          )}
          <View style={styles.qrWrap}>
            <QRCode value={badgeUrl} size={220} />
          </View>
          <Text style={styles.badgeHint}>
            Pide al visitante que escanee este código con la cámara de su teléfono para abrir su
            gafete virtual.
          </Text>
        </View>
        <TouchableOpacity style={styles.primaryButton} onPress={resetForm} activeOpacity={0.8}>
          <Text style={styles.primaryButtonText}>Nueva visita</Text>
        </TouchableOpacity>
      </ScrollView>
    );
  }

  // ─── Render: check-in form ─────────────────────────────────

  return (
    <KeyboardAwareScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, !online && { paddingTop: 56 }]}
      keyboardShouldPersistTaps="handled"
    >
      <PageHeader
        flush
        title={manual ? 'Visita sin QR' : 'Llegó una visita'}
        subtitle={manual ? 'Toma foto de su identificación y di a dónde va.' : undefined}
        right={manual ? (
          <PressableScale onPress={() => setManual(false)} style={styles.backBtn} accessibilityRole="button">
            <Text style={styles.backText}>Sí trae QR</Text>
          </PressableScale>
        ) : undefined}
      />

      {!manual ? (
        <>
          <PressableScale onPress={openScanner} hapticKind="medium" scaleTo={0.985} style={styles.scanHero} accessibilityRole="button" accessibilityLabel="Escanear código QR">
            <View style={styles.scanHeroIcon}><Feather name="maximize" size={40} color={colors.white} /></View>
            <Text style={styles.scanHeroTitle}>Escanear su QR</Text>
            <Text style={styles.scanHeroSub}>Sirve para entrar y para salir</Text>
          </PressableScale>

          <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
            <View style={{ flex: 1 }}><BigAction compact icon="credit-card" title="No trae QR" sub="Con identificación" onPress={() => setManual(true)} /></View>
            <View style={{ flex: 1 }}><BigAction compact icon="phone-incoming" title="Llamó un vecino" sub="Para autorizar a alguien" onPress={() => setPhoneOpen(true)} /></View>
          </View>

          {/* Passes valid today: a tap is enough if the visitor has no QR at hand */}
          {expected.length ? (
            <>
              <Text style={styles.expectedTitle}>
                Se esperan hoy ({expected.length}){!online ? <Text style={styles.offlineTag}> · sin conexión</Text> : null}
              </Text>
              <View style={{ gap: 8 }}>
                {expected.map((x) => (
                  <TouchableOpacity key={x.passToken} style={styles.expectedRow} onPress={() => openPass(x)} accessibilityRole="button">
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.dropdownName}>{x.visitorName}</Text>
                      <Text style={styles.dropdownUnit}>
                        {[x.towerName, x.unitNumber ? `Depto ${x.unitNumber}` : ''].filter(Boolean).join(' · ')}
                        {x.kind === 'GROUP' ? ` · Evento, han entrado ${x.uses}${x.maxUses != null ? ` de ${x.maxUses}` : ''}` : ''}
                        {x.kind === 'GUEST' ? ' · Huésped' : ''}
                        {x.createdByStaff ? ' · Por teléfono' : ''}
                      </Text>
                      {x.kind === 'STAFF' && (
                        <Text style={[styles.dropdownUnit, { color: x.state === 'VALID' ? '#0B6B36' : colors.warning, fontWeight: '600' }]}>
                          {scheduleLabel(x)}{x.state === 'VALID' ? '' : ' · más tarde'}
                        </Text>
                      )}
                    </View>
                    <Feather name="chevron-right" size={20} color={colors.gray400} />
                  </TouchableOpacity>
                ))}
              </View>
            </>
          ) : null}
        </>
      ) : null}

      {manual ? <>
      {/* STEP 1 — ID photo */}
      <SectionHeader number="1" title="¿Quién es?" />

      {photoUri ? (
        <View style={styles.photoContainer}>
          <Image source={{ uri: photoUri }} style={styles.photo} resizeMode="cover" />
          {ocrLoading && (
            <View style={styles.ocrOverlay}>
              <ActivityIndicator color={colors.white} />
              <Text style={styles.ocrOverlayText}>Leyendo el nombre…</Text>
            </View>
          )}
          <TouchableOpacity style={styles.retakeButton} onPress={pickPhoto}>
            <Text style={styles.retakeText}>Retomar foto</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <TouchableOpacity style={styles.photoPlaceholder} onPress={pickPhoto} activeOpacity={0.7}>
          <Feather name="credit-card" size={36} color={colors.gray400} style={styles.photoIcon} />
          <Text style={styles.photoText}>Tomar foto de la identificación</Text>
          <Text style={styles.photoSubtext}>Solo se lee el nombre. La foto no se guarda.</Text>
        </TouchableOpacity>
      )}

      <Text style={styles.label}>Nombre del visitante</Text>
      <TextInput
        style={styles.input}
        value={visitorName}
        onChangeText={(t) => {
          setVisitorName(t);
          autoFilledRef.current = false; // manual edit → no longer the OCR guess
        }}
        placeholder="Nombre y apellido"
        placeholderTextColor={colors.gray400}
        autoCapitalize="words"
      />

      {nameCandidates.length > 0 && (
        <View style={styles.chipsBlock}>
          <View style={styles.chipsHeader}>
            <Text style={styles.chipsHint}>¿El nombre no es correcto? Toca las partes correctas:</Text>
            {visitorName.length > 0 && (
              <TouchableOpacity onPress={() => setVisitorName('')}>
                <Text style={styles.chipsClear}>Limpiar</Text>
              </TouchableOpacity>
            )}
          </View>
          <View style={styles.chips}>
            {nameCandidates.map((c, i) => (
              <TouchableOpacity key={`${c}-${i}`} style={styles.chip} onPress={() => addCandidate(c)}>
                <Text style={styles.chipText}>{c}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      )}

      {/* STEP 2 — Destination department */}
      <SectionHeader number="2" title="¿A dónde va?" />

      <Text style={styles.label}>Torre</Text>
      <SelectField
        value={tower}
        options={towers}
        onChange={setTower}
        title="Elige la torre"
        placeholder="Elegir"
        accessibilityLabel="Torre"
      />

      <Text style={styles.label}>Número de departamento</Text>
      <TextInput
        style={styles.input}
        value={unit}
        onChangeText={(t) => setUnit(t.toUpperCase())}
        placeholder="Ej. 1003"
        keyboardType={unitKeyboard(allResidents.map((r) => r.unitNumber))}
        placeholderTextColor={colors.gray400}
        autoCapitalize="characters"
        autoCorrect={false}
        accessibilityLabel="Número de departamento"
      />

      <Text style={styles.label}>¿A quién viene a ver? (opcional)</Text>
      <TextInput
        style={styles.input}
        value={hostName}
        onChangeText={setHostName}
        placeholder="Nombre del residente"
        placeholderTextColor={colors.gray400}
        autoCapitalize="words"
        accessibilityLabel="Nombre del residente al que visita"
      />

      {selected ? (
        <View style={styles.selectedCard}>
          <Text style={styles.selectedName}>
            <Feather name="check" size={14} color={colors.primaryDark} />{' '}
            {[selected.towerName, selected.unitNumber ? `Depto ${selected.unitNumber}` : ''].filter(Boolean).join(' · ')}
          </Text>
          <Text style={styles.selectedUnit}>Se avisará a: {selected.fullName}</Text>
          {!!hostName.trim() && !hostMatch && (
            <Text style={styles.selectedUnit}>"{hostName.trim()}" no está registrado en este depto; se avisa al titular.</Text>
          )}
        </View>
      ) : (
        !!tower && !!unit.trim() && allResidents.length > 0 && (
          <Text style={styles.errorText}>No hay residentes registrados en {tower} {unit}.</Text>
        )
      )}

      <TouchableOpacity
        style={[styles.primaryButton, (!visitorName.trim() || !selected || submitting) && styles.disabled]}
        onPress={handleGenerate}
        disabled={!visitorName.trim() || !selected || submitting}
        activeOpacity={0.8}
      >
        {submitting ? (
          <ActivityIndicator color={colors.white} />
        ) : (
          <Text style={styles.primaryButtonText}>{selected ? `Registrar y avisar a ${selected.fullName.split(' ')[0]}` : 'Registrar entrada'}</Text>
        )}
      </TouchableOpacity>
      </> : null}

      {/* Check-out scanner */}
      <Modal visible={scannerOpen} animationType="slide" onRequestClose={() => setScannerOpen(false)}>
        <View style={styles.scannerContainer}>
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => onScan(data)}
          />
          <View style={styles.scannerOverlay}>
            <Text style={styles.scannerText}>Apunta al QR de la visita</Text>
            {checkingOut && <ActivityIndicator color={colors.white} style={{ marginTop: spacing.md }} />}
          </View>
          <TouchableOpacity style={styles.scannerClose} onPress={() => setScannerOpen(false)}>
            <Text style={styles.scannerCloseText}>Cancelar</Text>
          </TouchableOpacity>
        </View>
      </Modal>

      {/* Phone pass: resident without the app calls the guardhouse */}
      <Modal visible={phoneOpen} transparent animationType="slide" onRequestClose={resetPhone}>
        <View style={styles.passBackdrop}>
          <View style={[styles.passSheet, sheetKb.sheetStyle]}>
            <KeyboardAwareScrollView keyboardPadding={false} keyboardShouldPersistTaps="handled" style={{ maxHeight: sheetKb.maxHeight(560) }}>
              <Text style={styles.passKicker}>PASE POR TELÉFONO</Text>
              <Text style={styles.phoneIntro}>Para residentes que llaman a la caseta para autorizar una visita.</Text>
              {pResident ? (
                <TouchableOpacity style={styles.selectedCard} onPress={() => setPResident(null)} accessibilityRole="button" accessibilityLabel="Cambiar residente">
                  <Text style={styles.selectedName}>
                    <Feather name="check" size={14} color={colors.primaryDark} /> {pResident.fullName}
                  </Text>
                  <Text style={styles.selectedUnit}>
                    {[pResident.towerName, pResident.unitNumber ? `Depto ${pResident.unitNumber}` : ''].filter(Boolean).join(' · ')} · toca para cambiar
                  </Text>
                </TouchableOpacity>
              ) : (
                <>
                  <Field
                    label="¿Quién autoriza?"
                    icon="search"
                    value={pQuery}
                    onChangeText={setPQuery}
                    placeholder="Nombre o número de depto"
                    returnKeyType="search"
                    onSubmitEditing={searchPhoneResident}
                    autoCorrect={false}
                  />
                  <Button title="Buscar residente" variant="secondary" size="md" onPress={searchPhoneResident} style={{ marginTop: spacing.sm }} />
                  {pResults.length > 0 && (
                    <View style={styles.dropdown}>
                      {pResults.map((r) => (
                        <TouchableOpacity key={r.id} style={styles.dropdownItem} onPress={() => { setPResident(r); setPResults([]); }}>
                          <Text style={styles.dropdownName}>{r.fullName}</Text>
                          <Text style={styles.dropdownUnit}>{[r.towerName, r.unitNumber ? `Depto ${r.unitNumber}` : ''].filter(Boolean).join(' · ')}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </>
              )}
              <View style={{ height: spacing.md }} />
              <Field label="Nombre del visitante" icon="user" value={pVisitor} onChangeText={setPVisitor} placeholder="Ej. Lucía Ruiz (hija)" autoCapitalize="words" />
              <Text style={styles.label}>¿Cuándo?</Text>
              <View style={styles.chips}>
                <Chip label="Hoy" selected={pDays === 'today'} onPress={() => setPDays('today')} />
                <Chip label="Mañana" selected={pDays === 'tomorrow'} onPress={() => setPDays('tomorrow')} />
                <Chip label="Hoy y mañana" selected={pDays === 'both'} onPress={() => setPDays('both')} />
              </View>
              <Text style={styles.label}>Entradas</Text>
              <View style={styles.chips}>
                <Chip label="Una entrada" selected={!pUnlimited} onPress={() => setPUnlimited(false)} />
                <Chip label="Sin límite" selected={pUnlimited} onPress={() => setPUnlimited(true)} />
              </View>
              <View style={{ height: spacing.md }} />
              <Field label="Nota (opcional)" icon="message-circle" value={pNotes} onChangeText={setPNotes} placeholder="Ej. Viene a dejar medicinas" />
              <Button
                title="Autorizar visita"
                icon="check"
                onPress={savePhonePass}
                loading={pSaving}
                disabled={!pResident || !pVisitor.trim()}
                style={{ marginTop: spacing.md }}
              />
              <TouchableOpacity style={styles.passClose} onPress={resetPhone}>
                <Text style={styles.passCloseText}>Cancelar</Text>
              </TouchableOpacity>
            </KeyboardAwareScrollView>
          </View>
        </View>
      </Modal>

      {/* Resident pass confirmation */}
      <Modal visible={!!scannedPass} transparent animationType="fade" onRequestClose={() => setScannedPass(null)}>
        <View style={styles.passBackdrop}>
          {scannedPass && (() => {
            const ui = PASS_STATE_UI[scannedPass.state];
            const dept = [scannedPass.towerName, scannedPass.unitNumber ? `Depto ${scannedPass.unitNumber}` : '']
              .filter(Boolean)
              .join(' · ');
            const when = scannedPass.validFrom === scannedPass.validUntil
              ? fmtYmd(scannedPass.validFrom)
              : `${fmtYmd(scannedPass.validFrom)} – ${fmtYmd(scannedPass.validUntil)}`;
            const group = scannedPass.kind === 'GROUP';
            const entries = group
              ? `${scannedPass.uses}${scannedPass.maxUses != null ? ` de ${scannedPass.maxUses}` : ''} han entrado`
              : scannedPass.maxUses == null
                ? 'Ilimitadas'
                : `${Math.max(scannedPass.maxUses - scannedPass.uses, 0)} de ${scannedPass.maxUses}`;
            const left = group && scannedPass.maxUses != null ? Math.max(scannedPass.maxUses - scannedPass.uses, 0) : null;
            const maxNow = Math.min(50, left ?? 50);
            return (
              <View style={styles.passSheet}>
                <Text style={styles.passKicker}>
                  {group ? 'PASE GRUPAL · EVENTO' : scannedPass.kind === 'STAFF' ? 'PERSONAL DE SERVICIO' : scannedPass.kind === 'GUEST' ? 'PASE DE HUÉSPED' : 'PASE DE VISITA'}
                  {scannedPass.offline ? ' · SIN CONEXIÓN' : ''}
                </Text>
                <Text style={styles.passName}>{scannedPass.visitorName}</Text>
                <View style={[styles.passBadge, { backgroundColor: ui.bg }]}>
                  <Text style={[styles.passBadgeText, { color: ui.color }]}>{ui.label}</Text>
                </View>
                <View style={styles.passGrid}>
                  <PassField label="Visita a" value={dept || '—'} />
                  <PassField label="Autoriza" value={`${scannedPass.residentName || '—'}${scannedPass.createdByStaff ? ' (por teléfono)' : ''}`} />
                  <PassField label="Vigencia" value={when} />
                  <PassField label={group ? 'Personas' : 'Entradas'} value={entries} />
                  {scannedPass.kind === 'STAFF' && <PassField label="Horario" value={scheduleLabel(scannedPass)} />}
                </View>
                {scannedPass.offline ? (
                  <Text style={styles.passOffline}>Validado con la copia del teléfono. La entrada se envía al volver la señal.</Text>
                ) : null}
                {scannedPass.notes ? (
                  <View style={styles.passNote}>
                    <Feather name="message-circle" size={14} color={colors.gray600} />
                    <Text style={styles.passNoteText}>{scannedPass.notes}</Text>
                  </View>
                ) : null}
                {ui.reason ? (
                  <Text style={styles.passReason}>
                    {group && scannedPass.state === 'USED_UP'
                      ? 'Ya entraron todos los invitados de este evento.'
                      : scannedPass.state === 'OFF_SCHEDULE'
                        ? `Fuera de horario. Su pase es válido: ${scheduleLabel(scannedPass)}. Si el residente lo autoriza, regístralo como visita manual.`
                        : ui.reason}
                  </Text>
                ) : null}

                {groupDone ? (
                  <View style={styles.groupDone} accessibilityLiveRegion="polite">
                    <Feather name="check-circle" size={16} color={colors.success} />
                    <Text style={styles.groupDoneText}>{groupDone}</Text>
                  </View>
                ) : null}

                {group && scannedPass.state === 'VALID' ? (
                  <>
                    <Text style={styles.groupLabel}>¿Cuántas personas entran ahora?</Text>
                    <View style={styles.stepper}>
                      <TouchableOpacity
                        style={[styles.stepBtn, groupCount <= 1 && styles.disabled]}
                        onPress={() => setGroupCount((n) => Math.max(1, n - 1))}
                        disabled={groupCount <= 1}
                        accessibilityRole="button"
                        accessibilityLabel="Una persona menos"
                      >
                        <Feather name="minus" size={22} color={colors.gray800} />
                      </TouchableOpacity>
                      <Text style={styles.stepValue} accessibilityLabel={`${groupCount} personas`}>{groupCount}</Text>
                      <TouchableOpacity
                        style={[styles.stepBtn, groupCount >= maxNow && styles.disabled]}
                        onPress={() => setGroupCount((n) => Math.min(maxNow, n + 1))}
                        disabled={groupCount >= maxNow}
                        accessibilityRole="button"
                        accessibilityLabel="Una persona más"
                      >
                        <Feather name="plus" size={22} color={colors.gray800} />
                      </TouchableOpacity>
                    </View>
                    {left != null ? <Text style={styles.groupLeft}>Quedan {left} lugar{left === 1 ? '' : 'es'}</Text> : null}
                    <Field
                      label="Nombre (opcional)"
                      icon="user"
                      value={groupGuest}
                      onChangeText={setGroupGuest}
                      placeholder="Ej. Familia López"
                      autoCapitalize="words"
                      maxLength={80}
                      style={{ alignSelf: 'stretch', marginTop: spacing.sm }}
                    />
                    <TouchableOpacity
                      style={[styles.primaryButton, admitting && styles.disabled]}
                      onPress={admitGroup}
                      disabled={admitting}
                      activeOpacity={0.8}
                    >
                      {admitting ? (
                        <ActivityIndicator color={colors.white} />
                      ) : (
                        <Text style={styles.primaryButtonText}>
                          Registrar entrada · {groupCount} persona{groupCount === 1 ? '' : 's'}
                        </Text>
                      )}
                    </TouchableOpacity>
                  </>
                ) : !group && scannedPass.state === 'VALID' ? (
                  <TouchableOpacity
                    style={[styles.primaryButton, admitting && styles.disabled]}
                    onPress={admitPass}
                    disabled={admitting}
                    activeOpacity={0.8}
                  >
                    {admitting ? (
                      <ActivityIndicator color={colors.white} />
                    ) : (
                      <Text style={styles.primaryButtonText}>Dejar entrar</Text>
                    )}
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity style={styles.passClose} onPress={() => setScannedPass(null)}>
                  <Text style={styles.passCloseText}>{group ? (groupDone ? 'Listo' : 'Cerrar') : scannedPass.state === 'VALID' ? 'Cancelar' : 'Cerrar'}</Text>
                </TouchableOpacity>
              </View>
            );
          })()}
        </View>
      </Modal>
    </KeyboardAwareScrollView>
  );
}

function PassField({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.passField}>
      <Text style={styles.passFieldLabel}>{label}</Text>
      <Text style={styles.passFieldValue} numberOfLines={2}>{value}</Text>
    </View>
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
  backBtn: { minHeight: 44, justifyContent: 'center', paddingLeft: 8 },
  backText: { fontSize: fontSize.base, fontWeight: '700', color: colors.primary },
  scanHero: { marginTop: spacing.md, minHeight: 236, borderRadius: 28, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center' },
  scanHeroIcon: { width: 92, height: 92, borderRadius: 30, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
  scanHeroTitle: { fontFamily: fonts.displayBold, fontSize: 21, color: colors.white },
  scanHeroSub: { fontSize: fontSize.base, color: 'rgba(255,255,255,0.8)', marginTop: 4 },
  expectedRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 68, paddingHorizontal: 16, paddingVertical: 12, borderRadius: radius.lg, backgroundColor: colors.white },
  errorText: { fontSize: fontSize.sm, color: colors.error, marginTop: 6 },
  notifyBanner: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start', backgroundColor: colors.warningLight, borderRadius: radius.md, padding: spacing.md, marginTop: spacing.md, alignSelf: 'stretch' },
  notifyText: { flex: 1, fontSize: fontSize.sm, color: colors.gray800, lineHeight: 20, fontWeight: '600' },
  expectedHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.lg, gap: spacing.sm },
  expectedTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text, marginTop: spacing.lg, marginBottom: spacing.sm },
  expectedEmpty: { fontSize: fontSize.sm, color: colors.gray500, marginTop: spacing.xs, lineHeight: 19 },
  phoneBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 4 },
  phoneBtnText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primary },
  phoneIntro: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 4, marginBottom: spacing.md, lineHeight: 19 },
  passBackdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.6)', justifyContent: 'center', padding: spacing.lg },
  passSheet: { backgroundColor: colors.white, borderRadius: 20, padding: spacing.lg },
  passKicker: { fontSize: fontSize.xs, fontWeight: '700', letterSpacing: 1.2, color: colors.gray500, textAlign: 'center' },
  passName: { fontSize: fontSize.xl, fontWeight: '800', color: colors.gray900, textAlign: 'center', marginTop: 4 },
  passBadge: { alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 4, borderRadius: radius.full, marginTop: spacing.sm },
  passBadgeText: { fontSize: fontSize.sm, fontWeight: '700' },
  passGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: spacing.md },
  passField: {
    width: '48%',
    flexGrow: 1,
    backgroundColor: colors.gray50,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    padding: 10,
  },
  passFieldLabel: { fontSize: fontSize.xs, fontWeight: '700', color: colors.gray500, textTransform: 'uppercase' },
  passFieldValue: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray900, marginTop: 2 },
  passNote: { flexDirection: 'row', gap: 6, alignItems: 'flex-start', marginTop: spacing.sm },
  passNoteText: { flex: 1, fontSize: fontSize.sm, color: colors.gray700 },
  passReason: { fontSize: fontSize.sm, color: colors.error, textAlign: 'center', marginTop: spacing.md },
  passClose: { minHeight: 44, alignItems: 'center', justifyContent: 'center', marginTop: spacing.sm },
  passCloseText: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700 },
  groupLabel: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, textAlign: 'center' },
  stepper: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.lg, marginTop: spacing.sm },
  stepBtn: { width: 52, height: 52, borderRadius: 26, borderWidth: 1, borderColor: colors.gray200, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.white },
  stepValue: { fontSize: 32, fontWeight: '800', color: colors.gray900, minWidth: 48, textAlign: 'center' },
  groupLeft: { fontSize: fontSize.xs, color: colors.gray500, textAlign: 'center', marginTop: 4 },
  groupDone: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: colors.successLight, borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: 10, marginTop: spacing.md, alignSelf: 'stretch' },
  groupDoneText: { flex: 1, fontSize: fontSize.sm, fontWeight: '700', color: colors.success },
  container: { flex: 1, backgroundColor: colors.gray50 },
  content: { padding: spacing.md, paddingBottom: 140 },
  scanOutButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: 1.5,
    borderColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: 12,
    marginBottom: spacing.sm,
  },
  scanOutText: { color: colors.primary, fontSize: fontSize.base, fontWeight: '700' },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.lg, marginBottom: spacing.sm },
  sectionNumber: {
    width: 24,
    height: 24,
    borderRadius: radius.full,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: spacing.sm,
  },
  sectionNumberText: { color: colors.white, fontSize: fontSize.xs, fontWeight: '700' },
  sectionTitle: { fontSize: fontSize.md, fontWeight: '600', color: colors.gray800 },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginBottom: 6, marginTop: spacing.sm },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    fontSize: fontSize.base,
    color: colors.gray900,
  },
  chipsBlock: { marginTop: spacing.sm },
  chipsHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  chipsHint: { fontSize: fontSize.xs, color: colors.gray500, flex: 1 },
  chipsClear: { fontSize: fontSize.xs, color: colors.primary, fontWeight: '700', marginLeft: spacing.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  chip: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: radius.full,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  chipText: { fontSize: fontSize.sm, color: colors.gray800, fontWeight: '500' },
  dropdown: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    marginTop: spacing.xs,
    overflow: 'hidden',
  },
  dropdownItem: { padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.gray100 },
  dropdownName: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray900 },
  dropdownUnit: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  selectedCard: { backgroundColor: colors.primaryLight, borderRadius: radius.md, padding: spacing.md, marginTop: spacing.sm },
  selectedName: { fontSize: fontSize.base, fontWeight: '600', color: colors.primaryDark },
  selectedUnit: { fontSize: fontSize.sm, color: colors.primaryDark, opacity: 0.8, marginTop: 2 },
  photoPlaceholder: {
    backgroundColor: colors.white,
    borderWidth: 2,
    borderColor: colors.gray200,
    borderStyle: 'dashed',
    borderRadius: radius.md,
    paddingVertical: spacing.xl,
    alignItems: 'center',
  },
  photoIcon: { marginBottom: spacing.sm },
  photoText: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700 },
  photoSubtext: { fontSize: fontSize.sm, color: colors.gray400, marginTop: 4 },
  photoContainer: { borderRadius: radius.md, overflow: 'hidden', position: 'relative' },
  photo: { width: '100%', height: 200 },
  ocrOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
    gap: spacing.sm,
  },
  ocrOverlayText: { color: colors.white, fontSize: fontSize.base },
  retakeButton: {
    position: 'absolute',
    bottom: 8,
    right: 8,
    backgroundColor: colors.white,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  retakeText: { fontSize: fontSize.xs, color: colors.gray700, fontWeight: '600' },
  primaryButton: {
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: spacing.xl,
  },
  primaryButtonText: { color: colors.white, fontSize: fontSize.md, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  // Badge result
  badgeCenter: { alignItems: 'center' },
  badgeCard: {
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: spacing.lg,
    alignItems: 'center',
    width: '100%',
    borderWidth: 1,
    borderColor: colors.gray200,
    marginTop: spacing.md,
  },
  badgeTitle: { fontSize: fontSize.sm, fontWeight: '700', color: colors.success, textTransform: 'uppercase', letterSpacing: 1 },
  badgeName: { fontSize: fontSize.xl, fontWeight: '800', color: colors.gray900, marginTop: spacing.sm, textAlign: 'center' },
  badgeDept: { fontSize: fontSize.base, color: colors.gray600, marginTop: 4, marginBottom: spacing.lg },
  qrWrap: { padding: spacing.md, backgroundColor: colors.white, borderRadius: radius.md },
  badgeHint: { fontSize: fontSize.sm, color: colors.gray500, textAlign: 'center', marginTop: spacing.lg },
  // Scanner
  scannerContainer: { flex: 1, backgroundColor: colors.black },
  scannerOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  scannerText: {
    color: colors.white,
    fontSize: fontSize.md,
    fontWeight: '600',
    backgroundColor: 'rgba(0,0,0,0.5)',
    padding: spacing.md,
    borderRadius: radius.md,
    textAlign: 'center',
  },
  scannerClose: {
    position: 'absolute',
    bottom: 40,
    alignSelf: 'center',
    backgroundColor: colors.white,
    paddingHorizontal: spacing.xl,
    paddingVertical: 12,
    borderRadius: radius.full,
  },
  scannerCloseText: { color: colors.gray900, fontSize: fontSize.base, fontWeight: '700' },
  waButton: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: '#1DA851', borderRadius: radius.md, minHeight: 48, marginTop: spacing.sm, alignSelf: 'stretch',
  },
  waButtonText: { color: colors.white, fontSize: fontSize.base, fontWeight: '700' },
  offlineTag: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray500 },
  passOffline: { fontSize: fontSize.xs, color: colors.gray600, textAlign: 'center', marginTop: spacing.sm, lineHeight: 17 },
});
