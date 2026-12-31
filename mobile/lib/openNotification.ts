/** Tapping a notice opens what it is about. */
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import type { AuthUser } from './hooks/useAuth';

let handled: string | null = null;

function open(r: Notifications.NotificationResponse | null, user: AuthUser) {
  if (!r || user.role !== 'RESIDENT') return;
  const { identifier, content } = r.notification.request;
  if (handled === identifier) return;
  const data = (content.data ?? {}) as { packageId?: string; buildingId?: string; deliveryKeyId?: string; reservationId?: string; paymentResult?: string; receiptId?: string };
  if (data.buildingId && data.buildingId !== user.buildingId) return;
  handled = identifier;
  if (data.deliveryKeyId) {
    router.push({ pathname: '/(resident)/delivery-key', params: { requestId: data.deliveryKeyId } } as never);
    return;
  }
  if (data.receiptId) {
    router.push({ pathname: '/(resident)/payment-receipt', params: { id: data.receiptId } } as never);
    return;
  }
  if (data.reservationId) {
    // Approved or released: to the bookings. Rejected: to the reason and the explanation.
    if (data.paymentResult === 'REJECTED') router.push({ pathname: '/(resident)/amenity-payment', params: { id: data.reservationId } } as never);
    else router.navigate(`/(resident)/(tabs)/amenities${data.paymentResult === 'APPROVED' ? '?tab=mine' : ''}` as never);
    return;
  }
  if (data.packageId) router.push({ pathname: '/(resident)/[id]', params: { id: data.packageId, buildingId: user.buildingId ?? '' } } as never);
}

export function useNotificationOpen(user: AuthUser | null, ready: boolean) {
  useEffect(() => {
    if (!user || !ready || Platform.OS === 'web') return;
    // Opened from a notice while the app was closed.
    Notifications.getLastNotificationResponseAsync().then((r) => open(r, user)).catch(() => undefined);
    const tap = Notifications.addNotificationResponseReceivedListener((r) => open(r, user));
    // The red number on the icon goes away once the app is seen.
    const clear = () => { Notifications.setBadgeCountAsync(0).catch(() => undefined); };
    clear();
    const state = AppState.addEventListener('change', (s) => s === 'active' && clear());
    return () => { tap.remove(); state.remove(); };
  }, [user?.sub, user?.buildingId, ready]);
}
