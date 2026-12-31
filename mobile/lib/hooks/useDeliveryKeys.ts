/** Resident: the apartment's carrier keys, and whether the caseta is asking for one right now. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { myDeliveryKeys } from '../graphql/operations';

export type DeliveryKey = {
  id: string;
  buildingId: string;
  unitId: string;
  carrier: string;
  status: 'WAITING' | 'READY' | 'ON_MY_WAY' | 'NO_KEY' | 'USED';
  key?: string | null;
  residentName?: string | null;
  requestedBy?: string | null;
  seenBy: string[];
  residentReachable?: boolean | null;
  createdAt: string;
  expiresAt: string;
  usedAt?: string | null;
};

const client = generateClient();

export function useDeliveryKeys(enabled: boolean) {
  const [keys, setKeys] = useState<DeliveryKey[] | null>(null);
  const [failed, setFailed] = useState(false);
  const focused = useRef(false);

  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      const r = (await client.graphql({ query: myDeliveryKeys })) as { data: { myDeliveryKeys: DeliveryKey[] } };
      setKeys(r.data.myDeliveryKeys);
      setFailed(false);
    } catch {
      setFailed(true); // the rest of the screen still works
    }
  }, [enabled]);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      reload();
      return () => { focused.current = false; };
    }, [reload]),
  );
  // The notice arrives with the app closed: look again as soon as it opens.
  useEffect(() => {
    const s = AppState.addEventListener('change', (v) => { if (v === 'active' && focused.current) reload(); });
    return () => s.remove();
  }, [reload]);

  const asking = (keys ?? []).filter((k) => k.status === 'WAITING');
  const saved = (keys ?? []).filter((k) => k.status === 'READY');
  return { keys, asking, saved, failed, reload };
}
