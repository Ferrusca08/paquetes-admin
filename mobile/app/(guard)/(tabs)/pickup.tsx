/**
 * Guard — hand over a package.
 *
 * The screen opens on the code, which is what most people bring: six digits and
 * the package shows up by itself. "No trae código" goes to the unit search.
 *
 * Unit search (works for residents with or without the app):
 *   1. The resident says their unit ("Dublin 1003"); the guard searches it.
 *   2. All pending packages of that unit are listed; the guard taps one.
 *   3. Proof of pickup, only once the resident has the package in hand:
 *      - Unit with an active app account → the resident gives their code.
 *      - Unit without an active account (e.g. elderly residents) → the person
 *        writes their name and signs on the guard's screen.
 *   The server re-checks the account status, so the code can't be skipped.
 *
 * Shared slip: someone else brings the "ficha de retiro" the resident shared
 * (link/QR) → the guard scans it and hands over; the code stays hidden.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Alert, ActivityIndicator, Image, Keyboard, TextInput } from 'react-native';
import { DeliveryEvidenceSheet, METHOD_LABEL, fullDate, type DeliveredPkg } from '../../../components/DeliveryEvidence';
import * as ImagePicker from 'expo-image-picker';
import { useCameraPermissions } from 'expo-camera';
import { QrScannerModal } from '../../../components/QrScannerModal';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useOffline, isOnline, enqueuePickup, cacheGet, cacheSet, queuedPickupIds, ago } from '../../../lib/offline';
import {
  findUnitPendingPackages,
  findUnitDeliveredPackages,
  pendingPickupSnapshot,
  verifyPickupCode,
  verifyPackagePickupShare,
  getUploadUrl,
  confirmPickup,
  listTowers,
} from '../../../lib/graphql/operations';
import { router } from 'expo-router';
import { ACTION_BAR_SPACE, ActionBar, BigAction, Done, More, type DoneInfo } from '../../../components/flow';
import { refreshNotices } from '../../../lib/hooks/useNotices';
import { GuardNotices } from '../../../components/GuardNotices';
import { PageHeader, Button, Badge, PressableScale, Field, haptic, KeyboardAwareScrollView } from '../../../components/ui';
import { SignaturePad } from '../../../components/SignaturePad';
import { SelectField } from '../../../components/SelectField';
import { unitKeyboard } from '../../../lib/residents';
import { uploadToS3 } from '../../../lib/upload';
import { fonts, colors, spacing, fontSize, radius } from '../../../lib/theme';

type Pkg = {
  id: string;
  buildingId: string;
  residentName: string;
  recipientName?: string;
  packageType?: string;
  packageDescription?: string;
  towerName?: string;
  unitNumber?: string;
  carrier?: string;
  trackingNumber?: string;
  createdAt: string;
};

type UnitPickup = {
  unitId: string;
  towerName?: string;
  unitNumber?: string;
  hasActiveAccount: boolean;
  residentNames: string[];
  packages: Pkg[];
};

const client = generateClient();

const normTxt = (s?: string) =>
  (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

/** Same matching as the server's findUnitPendingPackages, over the local copy. */
function matchUnitsLocally(all: UnitPickup[], query: string, skip: Set<string>): UnitPickup[] {
  const q = normTxt(query)
    .replace(/[-#,.]/g, ' ')
    .replace(/\b(TORRE|DEPTO|DEPARTAMENTO|DEP|DPTO|EDIFICIO|NUMERO|NO)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // "Torre A" + "PH-2" or "101-A": compare the whole thing before splitting it.
  const whole = all.filter((u) => normTxt(`${u.towerName ?? ''} ${u.unitNumber ?? ''}`) === normTxt(query));
  if (whole.length) {
    return whole.map((u) => ({ ...u, packages: u.packages.filter((p) => !skip.has(p.id)) })).filter((u) => u.packages.length > 0);
  }
  const tokens = q.split(' ');
  let unitIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) if (/\d/.test(tokens[i])) { unitIdx = i; break; }
  if (unitIdx < 0) return [];
  const unitQ = tokens[unitIdx];
  const towerQ = tokens.filter((_, i) => i !== unitIdx).join(' ');
  return all
    .filter((u) => {
      const tower = normTxt(u.towerName);
      if (normTxt(u.unitNumber) !== unitQ) return false;
      return !towerQ || tower.includes(towerQ) || towerQ.includes(tower);
    })
    .map((u) => ({ ...u, packages: u.packages.filter((p) => !skip.has(p.id)) }))
    .filter((u) => u.packages.length > 0);
}

const TYPE_LABEL: Record<string, string> = { CAJA: 'Caja', SOBRE: 'Sobre', BOLSA: 'Bolsa', OTRO: 'Otro' };
const typeLabel = (t?: string | null, desc?: string | null) =>
  t === 'OTRO' && desc ? desc : t ? TYPE_LABEL[t] ?? '' : '';
const unitLabel = (t?: string, u?: string) => [t, u ? `Depto ${u}` : ''].filter(Boolean).join(' · ');
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });

const errMsg = (e: any, fallback: string) =>
  e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ¿])/, '') || fallback;

export default function PickupScreen() {
  const { user } = useAuth();
  const { online } = useOffline();
  // True while a package is picked: going back online must not change the screen.
  const busyRef = useRef(false);
  const [snapshotAt, setSnapshotAt] = useState<number | null>(null);
  const snapKey = `snapshot_${user?.buildingId}`;

  // Local copy of every pending package, for handing over without connection.
  const refreshSnapshot = useCallback(async () => {
    if (!user?.buildingId || !isOnline()) return;
    try {
      const r = (await client.graphql({
        query: pendingPickupSnapshot,
        variables: { buildingId: user.buildingId },
      })) as { data: { pendingPickupSnapshot: UnitPickup[] } };
      await cacheSet(snapKey, r.data.pendingPickupSnapshot);
      setSnapshotAt(Date.now());
    } catch {
      // keep the previous copy
    }
  }, [user?.buildingId, snapKey]);

  useEffect(() => {
    if (!online) setMode('unit');
    else if (!busyRef.current) setMode('code');
    if (online) refreshSnapshot();
    else cacheGet(snapKey).then((c) => setSnapshotAt(c?.at ?? null));
  }, [online, refreshSnapshot, snapKey]);

  const [mode, setMode] = useState<'unit' | 'code'>(isOnline() ? 'code' : 'unit');
  const [done, setDone] = useState<DoneInfo | null>(null);

  // Unit search: Torre (dropdown) + Departamento (number)
  const [tower, setTower] = useState('');
  const [unit, setUnit] = useState('');
  const [towers, setTowers] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [unitKb, setUnitKb] = useState<'default' | 'number-pad'>('number-pad');
  const [units, setUnits] = useState<UnitPickup[] | null>(null);

  // Delivered in the last 15 days for the searched unit + the one being viewed.
  const [delivered, setDelivered] = useState<DeliveredPkg[] | null>(null);
  const [lastQuery, setLastQuery] = useState('');
  const [viewing, setViewing] = useState<DeliveredPkg | null>(null);
  // Optional: who actually took the package when the resident gave the code.
  const [codeReceiver, setCodeReceiver] = useState('');
  const receiverRef = useRef<any>(null);

  // Selection + proof
  const [selected, setSelected] = useState<{ unit: UnitPickup; pkg: Pkg } | null>(null);
  busyRef.current = !!selected;
  const [code, setCode] = useState('');
  const [pickedUpBy, setPickedUpBy] = useState('');
  const [signature, setSignature] = useState('');
  const [drawing, setDrawing] = useState(false);
  // Unit has the app but whoever picks up has no code → signature + ID photo.
  const [noCode, setNoCode] = useState(false);

  // "Tengo el código" flow
  const [directCode, setDirectCode] = useState('');
  const [codePkg, setCodePkg] = useState<Pkg | null>(null);
  const [codeError, setCodeError] = useState('');

  // Shared pickup slip scanned from the QR
  const [camPerm, requestCamPerm] = useCameraPermissions();
  const [scanOpen, setScanOpen] = useState(false);
  const [slip, setSlip] = useState<{ pkg: Pkg; token: string; pickerName?: string | null } | null>(null);

  // Evidence photo (optional)
  const [evidenceUri, setEvidenceUri] = useState<string | null>(null);
  const [evidenceKey, setEvidenceKey] = useState<string | null>(null);
  const [uploadingEvidence, setUploadingEvidence] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (user?.buildingId) cacheGet<{ unitNumber?: string }[]>(`residents_${user.buildingId}`).then((c) => c && setUnitKb(unitKeyboard(c.data.map((r) => r.unitNumber))));
  }, [user?.buildingId]);

  // Building towers for the dropdown (cached for offline use).
  useEffect(() => {
    if (!user?.buildingId) return;
    const key = `towers_${user.buildingId}`;
    (async () => {
      const cached = (await cacheGet<string[]>(key))?.data;
      if (cached?.length) setTowers(cached);
      if (!isOnline()) {
        // Fallback: towers that appear in the offline pending-packages copy.
        if (!cached?.length) {
          const snap = (await cacheGet<UnitPickup[]>(snapKey))?.data ?? [];
          setTowers([...new Set(snap.map((u) => u.towerName).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b)));
        }
        return;
      }
      try {
        const r = (await client.graphql({ query: listTowers, variables: { buildingId: user.buildingId, limit: 200 } })) as {
          data: { listTowers: { items: { name: string }[] } };
        };
        const names = r.data.listTowers.items.map((t) => t.name).sort((a, b) => a.localeCompare(b));
        setTowers(names);
        cacheSet(key, names);
      } catch {
        // keep the cached list
      }
    })();
  }, [user?.buildingId, online, snapKey]);

  // ─── Search by unit ───────────────────────────────────────

  const loadDelivered = async (q: string) => {
    if (!user?.buildingId || !isOnline()) { setDelivered(null); return; }
    try {
      const r = (await client.graphql({
        query: findUnitDeliveredPackages,
        variables: { buildingId: user.buildingId, query: q, days: 15 },
      })) as { data: { findUnitDeliveredPackages: DeliveredPkg[] } };
      setDelivered(r.data.findUnitDeliveredPackages);
    } catch {
      setDelivered(null);
    }
  };

  const search = async () => {
    const q = `${tower} ${unit.trim()}`.trim();
    if (!user?.buildingId) {
      Alert.alert('Sin edificio asignado', 'Tu usuario no tiene un edificio asignado.');
      return;
    }
    if (!tower) {
      Alert.alert('Falta la torre', 'Selecciona la torre del departamento.');
      return;
    }
    if (!unit.trim()) {
      Alert.alert('Falta el departamento', 'Escribe el número de departamento, p. ej. 1003.');
      return;
    }
    setSearching(true);
    clearSelection();
    setLastQuery(q);
    if (!isOnline()) {
      setDelivered(null);
      const cached = (await cacheGet<UnitPickup[]>(snapKey))?.data ?? [];
      const found = matchUnitsLocally(cached, q, queuedPickupIds());
      setUnits(found);
      if (found.length === 1 && found[0].packages.length === 1) select(found[0], found[0].packages[0]);
      setSearching(false);
      return;
    }
    loadDelivered(q);
    try {
      const r = (await client.graphql({
        query: findUnitPendingPackages,
        variables: { buildingId: user.buildingId, query: q.trim() },
      })) as { data: { findUnitPendingPackages: UnitPickup[] } };
      const found = r.data.findUnitPendingPackages;
      setUnits(found);
      // A single unit with a single package → preselect it.
      if (found.length === 1 && found[0].packages.length === 1) select(found[0], found[0].packages[0]);
    } catch (e) {
      Alert.alert('Error', errMsg(e, 'No se pudo buscar el departamento.'));
    } finally {
      setSearching(false);
    }
  };

  const select = (unit: UnitPickup, pkg: Pkg) => {
    haptic('select');
    setSelected({ unit, pkg });
    // Reached through "No trae código": go straight to ID + signature.
    setNoCode(unit.hasActiveAccount && isOnline());
    setCode('');
    setSignature('');
    setPickedUpBy(unit.residentNames.length === 1 ? unit.residentNames[0] : '');
    setCodeReceiver('');
    setEvidenceUri(null);
    setEvidenceKey(null);
  };

  const clearSelection = () => {
    setSelected(null);
    setNoCode(false);
    setCode('');
    setSignature('');
    setPickedUpBy('');
    setCodeReceiver('');
    setEvidenceUri(null);
    setEvidenceKey(null);
  };

  // ─── "Tengo el código" ────────────────────────────────────

  const verifyDirect = async (typed?: string) => {
    const c = (typed ?? directCode).trim();
    if (c.length < 4) return;
    setSearching(true);
    setCodePkg(null);
    // The photo and the name belong to the previous package.
    setEvidenceUri(null);
    setEvidenceKey(null);
    setCodeReceiver('');
    try {
      const r = (await client.graphql({ query: verifyPickupCode, variables: { code: c } })) as {
        data: { verifyPickupCode: Pkg | null };
      };
      const p = r.data.verifyPickupCode;
      if (!p || (p as any).buildingId !== user?.buildingId) {
        haptic('error');
        setCodeError('Ese código no tiene paquetes pendientes. Pídele que lo revise en su app.');
      } else { haptic('success'); Keyboard.dismiss(); setCodePkg(p); }
    } catch {
      Alert.alert('Error', 'No se pudo verificar el código.');
    } finally {
      setSearching(false);
    }
  };

  // ─── Shared slip (QR) ─────────────────────────────────────

  const openScan = async () => {
    if (!camPerm?.granted) {
      const r = await requestCamPerm();
      if (!r.granted) {
        Alert.alert('Permiso requerido', 'Necesitamos la cámara para escanear la ficha.');
        return;
      }
    }
    setScanOpen(true);
  };

  const onSlipScan = async (data: string) => {
    setScanOpen(false);
    const t = data.trim();
    if (t.startsWith('PASS:') || /pase\.html#|badge\.html#/.test(t)) {
      Alert.alert('Es un pase de visita', 'Escanéalo en la pestaña Visitas.');
      return;
    }
    setSearching(true);
    try {
      const r = (await client.graphql({ query: verifyPackagePickupShare, variables: { token: t } })) as {
        data: { verifyPackagePickupShare: Pkg & { sharedPickerName?: string | null } };
      };
      const p = r.data.verifyPackagePickupShare;
      if (p.buildingId !== user?.buildingId) {
        Alert.alert('Otro edificio', 'Esta ficha es de un paquete de otro edificio.');
        return;
      }
      haptic('success');
      clearSelection();
      setCodePkg(null);
      setSlip({ pkg: p, token: t, pickerName: p.sharedPickerName });
      setCodeReceiver(p.sharedPickerName ?? '');
    } catch (e) {
      haptic('error');
      Alert.alert('Ficha no válida', errMsg(e, 'No se pudo leer la ficha. Pide el código o busca por departamento.'));
    } finally {
      setSearching(false);
    }
  };

  // ─── Evidence photo ───────────────────────────────────────

  const pickEvidence = async () => {
    if (!user?.buildingId) return;
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Permiso requerido', 'Necesitamos la cámara para la foto de evidencia.');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ quality: 0.6 });
    if (result.canceled || !result.assets[0]) return;
    const uri = result.assets[0].uri;
    setEvidenceUri(uri);
    setUploadingEvidence(true);
    try {
      const u = (await client.graphql({
        query: getUploadUrl,
        variables: { input: { buildingId: user.buildingId, fileExtension: 'jpg', purpose: 'evidence' } },
      })) as { data: { getUploadUrl: { uploadUrl: string; key: string } } };
      await uploadToS3(u.data.getUploadUrl.uploadUrl, uri);
      setEvidenceKey(u.data.getUploadUrl.key);
    } catch {
      Alert.alert('Error', noCode ? 'No se pudo subir la foto. Intenta de nuevo.' : 'No se pudo subir la foto. Puedes entregar sin evidencia.');
      setEvidenceUri(null);
      setEvidenceKey(null);
    } finally {
      setUploadingEvidence(false);
    }
  };

  // ─── Confirm ──────────────────────────────────────────────

  const deliver = async (pkg: Pkg, proof: { pickupCode?: string; shareToken?: string; signatureSvg?: string; pickedUpByName?: string; noCode?: boolean }) => {
    setConfirming(true);
    try {
      await client.graphql({
        query: confirmPickup,
        variables: {
          input: { buildingId: pkg.buildingId, packageId: pkg.id, evidencePhotoKey: evidenceKey ?? undefined, ...proof },
        },
      });
      haptic('success');
      refreshSnapshot();
      if (lastQuery) loadDelivered(lastQuery);
      // Drop the delivered package; keep the unit open if it has more.
      setUnits((prev) =>
        prev
          ?.map((u) => ({ ...u, packages: u.packages.filter((p) => p.id !== pkg.id) }))
          .filter((u) => u.packages.length > 0) ?? null,
      );
      const remaining =
        (units?.find((u) => u.packages.some((p) => p.id === pkg.id))?.packages.length ?? 1) - 1;
      clearSelection();
      setCodePkg(null);
      setSlip(null);
      setDirectCode('');
      if (user?.buildingId) refreshNotices(user.buildingId);
      setDone({
        title: 'Paquete entregado',
        text: remaining > 0
          ? `Este departamento tiene ${remaining} paquete${remaining === 1 ? '' : 's'} más.`
          : `Quedó registrado para ${unitLabel(pkg.towerName, pkg.unitNumber) || pkg.residentName}.`,
        next: remaining > 0 ? { label: 'Entregar el siguiente', icon: 'package', onPress: () => {} } : { label: 'Entregar otro', icon: 'package', onPress: () => setMode('code') },
        close: { label: 'Terminar', onPress: () => { if (isOnline()) setMode('code'); setUnits(null); setDelivered(null); } },
      });
      if (remaining === 0) { setUnit(''); setTower(''); }
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo entregar', errMsg(e, 'Intenta de nuevo.'));
    } finally {
      setConfirming(false);
    }
  };

  // Offline handover: queued with the signature; synced and flagged later.
  const deliverOffline = async (unit: UnitPickup, pkg: Pkg) => {
    setConfirming(true);
    try {
      await enqueuePickup({
        input: { buildingId: pkg.buildingId, packageId: pkg.id, signatureSvg: signature, pickedUpByName: pickedUpBy.trim() },
        label: `${pkg.carrier || 'Paquete'} · ${[unit.towerName, unit.unitNumber].filter(Boolean).join(' ')}`,
      });
      haptic('success');
      const remaining = unit.packages.length - 1;
      setUnits((prev) =>
        prev
          ?.map((u) => ({ ...u, packages: u.packages.filter((p) => p.id !== pkg.id) }))
          .filter((u) => u.packages.length > 0) ?? null,
      );
      clearSelection();
      setDone({
        tone: 'offline',
        title: 'Entrega guardada',
        text: `Se enviará sola al volver la señal.${remaining > 0 ? ` Quedan ${remaining} paquete${remaining === 1 ? '' : 's'} más de este departamento.` : ''}`,
      });
      if (remaining === 0) { setUnit(''); setTower(''); }
    } finally {
      setConfirming(false);
    }
  };

  const confirmSelected = () => {
    if (!selected) return;
    if (!online) {
      if (!pickedUpBy.trim()) {
        Alert.alert('Falta el nombre', 'Escribe el nombre de quien recoge.');
        return;
      }
      if (!signature) {
        Alert.alert('Falta la firma', 'Sin conexión, la entrega se confirma con firma.');
        return;
      }
      deliverOffline(selected.unit, selected.pkg);
      return;
    }
    if (selected.unit.hasActiveAccount && noCode) {
      if (!pickedUpBy.trim()) {
        Alert.alert('Falta el nombre', 'Escribe el nombre de quien recoge, como aparece en su identificación.');
        return;
      }
      if (!signature) {
        Alert.alert('Falta la firma', 'Pide que firme en la pantalla.');
        return;
      }
      if (!evidenceKey) {
        Alert.alert('Falta la identificación', 'Toma una foto de la identificación de quien recoge.');
        return;
      }
      Alert.alert(
        'Entregar sin código',
        `Se avisará al residente que el paquete se entregó a ${pickedUpBy.trim()}. ¿Continuar?`,
        [
          { text: 'Cancelar', style: 'cancel' },
          { text: 'Entregar', onPress: () => deliver(selected.pkg, { signatureSvg: signature, pickedUpByName: pickedUpBy.trim(), noCode: true }) },
        ],
      );
      return;
    }
    if (selected.unit.hasActiveAccount) {
      if (code.trim().length < 4) {
        Alert.alert('Falta el código', 'Pide al residente el código de retiro de su app.');
        return;
      }
      deliver(selected.pkg, { pickupCode: code.trim(), pickedUpByName: codeReceiver.trim() || undefined });
    } else {
      if (!pickedUpBy.trim()) {
        Alert.alert('Falta el nombre', 'Escribe el nombre de quien recoge.');
        return;
      }
      if (!signature) {
        Alert.alert('Falta la firma', 'Pide que firme en la pantalla.');
        return;
      }
      deliver(selected.pkg, { signatureSvg: signature, pickedUpByName: pickedUpBy.trim() });
    }
  };

  // ─── Render ───────────────────────────────────────────────

  const evidenceBlock = (
    <View style={{ marginTop: spacing.md }}>
      {evidenceUri ? (
        <View style={styles.photoContainer}>
          <Image source={{ uri: evidenceUri }} style={styles.photo} resizeMode="cover" />
          {uploadingEvidence ? (
            <View style={styles.overlay}>
              <ActivityIndicator color={colors.white} />
            </View>
          ) : (
            <PressableScale style={styles.retake} onPress={pickEvidence}>
              <Text style={styles.retakeText}>Retomar</Text>
            </PressableScale>
          )}
        </View>
      ) : (
        <PressableScale style={styles.evidenceBtn} onPress={pickEvidence} accessibilityRole="button">
          <Feather name="camera" size={16} color={colors.gray600} />
          <Text style={styles.evidenceText}>{noCode ? 'Foto de la identificación (obligatoria)' : 'Foto de evidencia (opcional)'}</Text>
        </PressableScale>
      )}
    </View>
  );

  const codeReady = mode === 'code' && !!codePkg && !slip;
  return (
    <View style={styles.container}>
    <KeyboardAwareScrollView
      contentContainerStyle={[styles.content, codeReady && { paddingBottom: 140 + ACTION_BAR_SPACE }, !online && { paddingTop: 56 }]}
      scrollEnabled={!drawing}
    >
      <PageHeader
        flush
       
        title={mode === 'unit' ? 'Buscar por depto' : 'Vienen por un paquete'}
        subtitle={slip ? undefined : mode === 'unit' ? (online ? 'Se entrega con identificación y firma.' : 'Sin internet: se entrega con firma.') : 'Pide el código de 6 números que ve en su app.'}
        right={
          mode === 'unit' && online ? (
            <PressableScale onPress={() => { setMode('code'); clearSelection(); setUnits(null); setDelivered(null); }} style={styles.back} accessibilityRole="button">
              <Text style={styles.backText}>Sí trae código</Text>
            </PressableScale>
          ) : undefined
        }
      />

      {slip && (
        <View style={[styles.unitCard, styles.slipCard]}>
          <Badge label="Ficha compartida por el residente" icon="share-2" color={colors.success} bg={colors.successLight} />
          <Text style={[styles.unitTitle, { marginTop: spacing.sm }]}>{unitLabel(slip.pkg.towerName, slip.pkg.unitNumber)}</Text>
          <Text style={styles.unitResidents}>{slip.pkg.residentName}</Text>
          <Text style={[styles.pkgMeta, { marginTop: 6 }]}>
            {[typeLabel(slip.pkg.packageType, slip.pkg.packageDescription), slip.pkg.carrier, slip.pkg.trackingNumber].filter(Boolean).join(' · ') || 'Paquete'}
            {slip.pkg.recipientName && slip.pkg.recipientName !== slip.pkg.residentName ? ` · Para ${slip.pkg.recipientName}` : ''}
          </Text>
          <View style={{ marginTop: spacing.md }}>
            <Field
              label="¿Quién lo recoge?"
              helper={slip.pickerName ? 'Nombre que indicó el residente. Corrígelo si es otra persona.' : 'Opcional: escribe el nombre de quien se lo lleva.'}
              icon="user"
              value={codeReceiver}
              onChangeText={setCodeReceiver}
              placeholder="Nombre de quien recibe"
              autoCapitalize="words"
              maxLength={120}
            />
          </View>
          {evidenceBlock}
          <Button
            title={codeReceiver.trim() ? `Entregar a ${codeReceiver.trim().split(' ')[0]}` : 'Confirmar entrega'}
            icon="check"
            onPress={() => deliver(slip.pkg, { shareToken: slip.token, pickedUpByName: codeReceiver.trim() || undefined })}
            loading={confirming}
            disabled={uploadingEvidence}
            style={{ marginTop: spacing.md }}
          />
          <Button
            title="Cancelar"
            variant="ghost"
            size="md"
            onPress={() => { setSlip(null); setCodeReceiver(''); setEvidenceUri(null); setEvidenceKey(null); }}
            style={{ marginTop: spacing.sm }}
          />
        </View>
      )}

      {slip ? null : mode === 'unit' ? (
        <>
          <Text style={styles.fieldLabel}>Torre</Text>
          <SelectField
            value={tower}
            options={towers}
            onChange={(t) => { setTower(t); setUnits(null); setDelivered(null); clearSelection(); }}
            title="Elige la torre"
            placeholder="Elegir"
            accessibilityLabel="Torre"
          />
          <Text style={styles.fieldLabel}>Departamento</Text>
          <View style={styles.searchRow}>
            <View style={styles.searchBox}>
              <Feather name="hash" size={18} color={colors.gray400} />
              <TextInput
                style={styles.searchInput}
                value={unit}
                onChangeText={(t) => { setUnit(t.toUpperCase()); setUnits(null); setDelivered(null); }}
                placeholder="Ej. 1003"
                keyboardType={unitKb}
                placeholderTextColor={colors.gray400}
                returnKeyType="search"
                onSubmitEditing={() => search()}
                autoCapitalize="characters"
                autoCorrect={false}
                accessibilityLabel="Número de departamento"
              />
            </View>
            <Button title="Buscar" size="md" onPress={() => search()} loading={searching} style={{ minWidth: 96 }} />
          </View>

          {units && units.length === 0 && !searching && (
            <View style={styles.empty}>
              <Feather name="inbox" size={28} color={colors.gray400} />
              <Text style={styles.emptyTitle}>No tiene paquetes</Text>
              <Text style={styles.emptyText}>Revisa que la torre y el número sean correctos.</Text>
            </View>
          )}

          {units?.map((u) => (
            <View key={u.unitId} style={styles.unitCard}>
              <View style={styles.unitHead}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.unitTitle}>{unitLabel(u.towerName, u.unitNumber)}</Text>
                  {u.residentNames.length > 0 && (
                    <Text style={styles.unitResidents} numberOfLines={2}>{u.residentNames.join(', ')}</Text>
                  )}
                </View>
                {u.hasActiveAccount ? (
                  <Badge label="App activa" icon="smartphone" color={colors.success} bg={colors.successLight} />
                ) : (
                  <Badge label="Sin app" icon="edit-3" color={colors.warning} bg={colors.warningLight} />
                )}
              </View>

              <Text style={styles.pkgCount}>
                {u.packages.length === 1 ? 'Tiene 1 paquete' : `Tiene ${u.packages.length} paquetes. Toca el que vas a entregar`}
              </Text>

              {u.packages.map((p) => {
                const isSel = selected?.pkg.id === p.id;
                return (
                  <PressableScale
                    key={p.id}
                    onPress={() => (isSel ? clearSelection() : select(u, p))}
                    hapticKind={null}
                    style={[styles.pkgRow, isSel && styles.pkgRowSel]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSel }}
                  >
                    <View style={[styles.radio, isSel && styles.radioSel]}>
                      {isSel && <Feather name="check" size={14} color={colors.white} />}
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.pkgCarrier}>{[typeLabel(p.packageType, p.packageDescription), p.carrier].filter(Boolean).join(' · ') || 'Paquete'}</Text>
                      <Text style={styles.pkgMeta} numberOfLines={1}>
                        {[p.recipientName && p.recipientName !== p.residentName ? `Para ${p.recipientName}` : '', p.trackingNumber]
                          .filter(Boolean)
                          .join(' · ') || 'Sin guía'}
                      </Text>
                    </View>
                    <Text style={styles.pkgDate}>{shortDate(p.createdAt)}</Text>
                  </PressableScale>
                );
              })}

              {/* Proof of pickup for the selected package of this unit */}
              {selected && selected.unit.unitId === u.unitId && (
                <View style={styles.proof}>
                  <View style={styles.stepNote}>
                    <Feather name="package" size={16} color={colors.primaryDark} />
                    <Text style={styles.stepNoteText}>
                      {online
                        ? u.hasActiveAccount && noCode
                          ? 'Pide su identificación, tómale foto y que firme. Le avisaremos al vecino.'
                          : `Entrega el paquete y después pide ${u.hasActiveAccount ? 'el código' : 'la firma'}.`
                        : 'Sin conexión: entrega el paquete y pide la firma. Se enviará al volver la señal.'}
                    </Text>
                  </View>

                  {online && u.hasActiveAccount && !noCode ? (
                    <>
                      <Field
                        label="Código de retiro"
                        helper="Lo tiene el residente en su app (6 dígitos)."
                        icon="key"
                        value={code}
                        onChangeText={(t) => setCode(t.replace(/\D/g, ''))}
                        keyboardType="number-pad"
                        maxLength={6}
                        placeholder="••••••"
                        returnKeyType="next"
                        onSubmitEditing={() => receiverRef.current?.focus()}
                      />
                      <Field
                        ref={receiverRef}
                        label="¿Quién lo recibió? (opcional)"
                        returnKeyType="done"
                        helper="Si no es el residente, escribe el nombre de quien se lo lleva."
                        icon="user"
                        value={codeReceiver}
                        onChangeText={setCodeReceiver}
                        placeholder="Nombre de quien recibe"
                        autoCapitalize="words"
                        maxLength={120}
                      />
                      <PressableScale
                        onPress={() => { setNoCode(true); setCode(''); }}
                        style={styles.noCodeLink}
                        accessibilityRole="button"
                        accessibilityLabel="No trae el código: entregar con firma e identificación"
                      >
                        <Feather name="help-circle" size={15} color={colors.primary} />
                        <Text style={styles.noCodeText}>No trae código: entregar con identificación</Text>
                      </PressableScale>
                    </>
                  ) : (
                    <>
                      <Field
                        label="Nombre de quien recoge"
                        icon="user"
                        value={pickedUpBy}
                        onChangeText={setPickedUpBy}
                        placeholder="Nombre completo"
                        autoCapitalize="words"
                      />
                      <Text style={styles.sigLabel}>Firma</Text>
                      <SignaturePad onChange={setSignature} onDrawingChange={setDrawing} />
                      {online && u.hasActiveAccount && noCode && (
                        <PressableScale onPress={() => setNoCode(false)} style={styles.noCodeLink} accessibilityRole="button">
                          <Feather name="key" size={15} color={colors.primary} />
                          <Text style={styles.noCodeText}>Sí trae el código</Text>
                        </PressableScale>
                      )}
                    </>
                  )}

                  {online && evidenceBlock}

                  <Button
                    title="Entregar paquete"
                    icon="check"
                    onPress={confirmSelected}
                    loading={confirming}
                    disabled={
                      uploadingEvidence ||
                      (online && u.hasActiveAccount && !noCode
                        ? code.length < 6
                        : !signature || !pickedUpBy.trim() || (online && u.hasActiveAccount && noCode && !evidenceKey))
                    }
                    style={{ marginTop: spacing.md }}
                  />
                </View>
              )}
            </View>
          ))}

          {delivered && delivered.length > 0 && (
            <View style={styles.unitCard}>
              <Text style={styles.sectionTitle}>Entregados · últimos 15 días</Text>
              <Text style={styles.pkgCount}>Toca uno para ver la evidencia de entrega</Text>
              {delivered.map((p) => (
                <PressableScale
                  key={p.id}
                  onPress={() => setViewing(p)}
                  style={styles.pkgRow}
                  accessibilityRole="button"
                  accessibilityLabel={`Ver evidencia de ${p.carrier || 'paquete'} entregado ${fullDate(p.deliveredAt)}`}
                >
                  <View style={[styles.radio, styles.doneDot]}>
                    <Feather name="check" size={13} color={colors.success} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pkgCarrier} numberOfLines={1}>
                      {[typeLabel(p.packageType, p.packageDescription), p.carrier].filter(Boolean).join(' · ') || 'Paquete'}
                    </Text>
                    <Text style={styles.pkgMeta} numberOfLines={1}>
                      {[p.pickedUpByName ? `Recibió ${p.pickedUpByName}` : '', p.deliveryMethod ? METHOD_LABEL[p.deliveryMethod] ?? '' : '']
                        .filter(Boolean)
                        .join(' · ') || 'Entregado'}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 2 }}>
                    <Text style={styles.pkgDate}>{p.deliveredAt ? shortDate(p.deliveredAt) : ''}</Text>
                    <Feather name="chevron-right" size={16} color={colors.gray400} />
                  </View>
                </PressableScale>
              ))}
            </View>
          )}
          {delivered && delivered.length === 0 && units !== null && !searching && (
            <Text style={styles.cacheNote}>Sin entregas en los últimos 15 días.</Text>
          )}

          {!online && (
            <Text style={styles.cacheNote}>
              Sin conexión · usando la lista guardada {snapshotAt ? ago(snapshotAt) : '(aún no hay una guardada)'}
            </Text>
          )}

        </>
      ) : (
        <>
          <TextInput
            style={[styles.codeBig, !!codeError && { borderColor: colors.error }, !!codePkg && { borderColor: colors.success }]}
            value={directCode}
            onChangeText={(t) => {
              const c = t.replace(/\D/g, '');
              setDirectCode(c);
              setCodePkg(null);
              setCodeError('');
              // Six digits are the whole code: no button to press.
              if (c.length === 6) verifyDirect(c);
            }}
            placeholder="000000"
            placeholderTextColor={colors.gray300}
            keyboardType="number-pad"
            maxLength={6}
            textContentType="oneTimeCode"
            accessibilityLabel="Código de retiro de 6 números"
          />
          {searching ? <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.lg }} /> : null}
          {codeError ? <Text style={styles.codeError} accessibilityLiveRegion="polite">{codeError}</Text> : null}

          {codePkg ? (
            <>
              <View style={styles.found}>
                <View style={styles.foundIcon}><Feather name="package" size={26} color={colors.white} /></View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.foundUnit}>{unitLabel(codePkg.towerName, codePkg.unitNumber)}</Text>
                  <Text style={styles.foundName}>{codePkg.residentName}</Text>
                  <Text style={styles.foundMeta}>
                    {[typeLabel(codePkg.packageType, codePkg.packageDescription), codePkg.carrier].filter(Boolean).join(' de ') || 'Paquete'}
                    {codePkg.trackingNumber ? `\nGuía ${codePkg.trackingNumber}` : ''}
                  </Text>
                </View>
              </View>
              <View style={{ marginTop: spacing.md }}>
                <More title="¿Lo recoge otra persona?" summary={codeReceiver.trim() || (evidenceUri ? 'Con foto' : 'Agrega su nombre o una foto')}>
                  <Field label="Nombre de quien se lo lleva" icon="user" value={codeReceiver} onChangeText={setCodeReceiver} placeholder="Nombre y apellido" autoCapitalize="words" maxLength={120} />
                  {evidenceBlock}
                </More>
              </View>
            </>
          ) : searching ? null : (
            <View style={{ gap: 10, marginTop: spacing.lg }}>
              <BigAction icon="maximize" title="Trae un QR" sub="Se lo compartió el vecino" onPress={openScan} />
              <BigAction icon="credit-card" title="No trae código" sub="Busca su depto y pide identificación" onPress={() => { setMode('unit'); setCodePkg(null); setDirectCode(''); setCodeError(''); }} />
              <PressableScale style={styles.historyRow} onPress={() => router.push('/(guard)/history')} accessibilityRole="button">
                <Feather name="clock" size={20} color={colors.primary} />
                <Text style={styles.historyText}>Historial de entregas</Text>
                <Feather name="chevron-right" size={20} color={colors.gray400} />
              </PressableScale>
              <GuardNotices />
            </View>
          )}
        </>
      )}

      <DeliveryEvidenceSheet pkg={viewing} onClose={() => setViewing(null)} />
      <QrScannerModal
        visible={scanOpen}
        title="Escanea la ficha de retiro del paquete"
        onScan={onSlipScan}
        onClose={() => setScanOpen(false)}
      />
    </KeyboardAwareScrollView>
    {codeReady && codePkg ? (
      <ActionBar
        title="Entregar paquete"
        icon="check"
        onPress={() => deliver(codePkg, { pickupCode: directCode, pickedUpByName: codeReceiver.trim() || undefined })}
        loading={confirming}
        disabled={uploadingEvidence}
      />
    ) : null}
    <Done info={done} onClose={() => setDone(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  historyRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingHorizontal: 16, borderRadius: 20, backgroundColor: colors.white },
  historyText: { flex: 1, fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  back: { minHeight: 44, justifyContent: 'center', paddingLeft: 8 },
  backText: { fontSize: fontSize.base, fontWeight: '700', color: colors.primary },
  codeBig: {
    marginTop: spacing.md, minHeight: 96, borderRadius: 24, borderWidth: 2.5, borderColor: colors.primary, backgroundColor: colors.white,
    fontFamily: fonts.display, fontSize: 44, letterSpacing: 10, textAlign: 'center', color: colors.ink,
  },
  codeError: { fontSize: 16, lineHeight: 22, color: '#C4262B', textAlign: 'center', marginTop: spacing.md, fontWeight: '600' },
  found: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: spacing.md, padding: 16, borderRadius: 24, backgroundColor: colors.successLight },
  foundIcon: { width: 52, height: 52, borderRadius: 26, backgroundColor: colors.success, alignItems: 'center', justifyContent: 'center' },
  foundUnit: { fontFamily: fonts.display, fontSize: 21, lineHeight: 26, color: colors.ink, letterSpacing: -0.3 },
  foundName: { fontSize: 16, color: '#1C4B33', marginTop: 1 },
  foundMeta: { fontSize: fontSize.sm + 1, lineHeight: 19, color: '#1C4B33', marginTop: 4 },
  content: { padding: spacing.md, paddingBottom: 176 },
  searchRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'stretch' },
  fieldLabel: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, marginBottom: 6 },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    minHeight: 52,
  },
  searchInput: { flex: 1, fontSize: fontSize.md, color: colors.gray900, paddingVertical: 12 },
  codeInput: { fontSize: fontSize.xl, fontWeight: '700', letterSpacing: 6, textAlign: 'center', color: colors.gray900 },
  empty: { alignItems: 'center', paddingVertical: spacing.xl, gap: 6 },
  emptyTitle: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray800 },
  emptyText: { fontSize: fontSize.sm, color: colors.gray500, textAlign: 'center' },
  unitCard: {
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: spacing.md,
    marginTop: spacing.md,
    borderWidth: 1,
    borderColor: colors.gray100,
  },
  unitHead: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  unitTitle: { fontSize: fontSize.lg, fontWeight: '700', color: colors.gray900 },
  unitResidents: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  pkgCount: { fontSize: fontSize.xs, color: colors.gray500, marginTop: spacing.sm, marginBottom: 4 },
  pkgRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 12,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.gray100,
    marginTop: 6,
    minHeight: 56,
  },
  pkgRowSel: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: colors.gray300,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioSel: { backgroundColor: colors.primary, borderColor: colors.primary },
  pkgCarrier: { fontSize: fontSize.base, fontWeight: '700', color: colors.gray900 },
  pkgMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 1 },
  pkgDate: { fontSize: fontSize.xs, color: colors.gray400 },
  proof: { marginTop: spacing.md, paddingTop: spacing.md, borderTopWidth: 1, borderTopColor: colors.gray100, gap: spacing.sm },
  stepNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.primaryLight,
    borderRadius: radius.md,
    padding: spacing.sm,
  },
  stepNoteText: { flex: 1, fontSize: fontSize.sm, color: colors.primaryDark, fontWeight: '600' },
  sigLabel: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.xs },
  evidenceBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderStyle: 'dashed',
    borderRadius: radius.md,
    minHeight: 48,
  },
  noCodeLink: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, marginTop: spacing.xs },
  noCodeText: { fontSize: fontSize.sm, color: colors.primary, fontWeight: '600', flex: 1 },
  evidenceText: { fontSize: fontSize.sm, color: colors.gray600, fontWeight: '600' },
  photoContainer: { borderRadius: radius.md, overflow: 'hidden' },
  photo: { width: '100%', height: 160 },
  overlay: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center' },
  retake: { position: 'absolute', bottom: 8, right: 8, backgroundColor: colors.white, borderRadius: radius.sm, paddingHorizontal: 10, paddingVertical: 6 },
  retakeText: { fontSize: fontSize.xs, color: colors.gray700, fontWeight: '600' },
  switchLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: spacing.lg,
    minHeight: 44,
  },
  cacheNote: { textAlign: 'center', fontSize: fontSize.xs, color: colors.gray500, marginTop: spacing.md },
  switchText: { color: colors.primary, fontSize: fontSize.sm, fontWeight: '600' },
  scanBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.gray100,
    padding: spacing.sm,
    paddingRight: spacing.md,
    minHeight: 64,
  },
  scanIcon: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
  scanTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.gray900 },
  scanSub: { fontSize: fontSize.xs, color: colors.gray500, marginTop: 2 },
  slipCard: { borderColor: colors.success, borderWidth: 1.5 },
  sectionTitle: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  doneDot: { borderColor: colors.successLight, backgroundColor: colors.successLight },
});
