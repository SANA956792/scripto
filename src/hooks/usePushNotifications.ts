import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';

export type PushPermissionState = NotificationPermission | 'unsupported';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function isPushApiSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

export function usePushNotifications() {
  const { user, apiFetch } = useAuth();
  const [supported] = useState<boolean>(() => isPushApiSupported());
  const [permission, setPermission] = useState<PushPermissionState>(() =>
    isPushApiSupported() ? Notification.permission : 'unsupported'
  );
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isSubscribing, setIsSubscribing] = useState(false);
  const [activeSubscriptionCount, setActiveSubscriptionCount] = useState(0);
  const [statusError, setStatusError] = useState<string | null>(null);

  const syncSubscriptionStatus = useCallback(async () => {
    if (!supported) {
      setPermission('unsupported');
      setIsSubscribed(false);
      return;
    }

    const currentPerm = Notification.permission;
    setPermission(currentPerm);

    if (!user) {
      setIsSubscribed(false);
      setActiveSubscriptionCount(0);
      return;
    }

    try {
      const registration = await navigator.serviceWorker.ready;
      let browserSub = await registration.pushManager.getSubscription();

      const statusRes = await apiFetch('/api/push/status');
      const statusData = await statusRes.json().catch(() => ({}));
      const serverCount = Number(statusData.activeSubscriptions || 0);
      setActiveSubscriptionCount(serverCount);

      // Re-sync existing browser push subscription to server if granted and missing server-side
      if (currentPerm === 'granted' && browserSub) {
        const subJson = browserSub.toJSON();
        const serverEndpoints: string[] = Array.isArray(statusData.subscriptions)
          ? statusData.subscriptions.map((s: { endpoint: string }) => s.endpoint)
          : [];
        if (!serverEndpoints.includes(browserSub.endpoint)) {
          await apiFetch('/api/push/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subscription: subJson }),
          });
          setActiveSubscriptionCount((prev) => Math.max(1, prev));
        }
        setIsSubscribed(true);
      } else {
        // Also if granted but browser lost its subscription, silently re-subscribe
        if (currentPerm === 'granted' && !browserSub) {
          const keyRes = await apiFetch('/api/push/vapid-public-key');
          if (keyRes.ok) {
            const { publicKey } = await keyRes.json();
            if (publicKey) {
              const appKey = urlBase64ToUint8Array(publicKey);
              browserSub = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: appKey.buffer as ArrayBuffer,
              });
              await apiFetch('/api/push/subscribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ subscription: browserSub.toJSON() }),
              });
              setActiveSubscriptionCount((prev) => Math.max(1, prev));
              setIsSubscribed(true);
              return;
            }
          }
        }
        setIsSubscribed(Boolean(browserSub));
      }
    } catch {
      // Keep quiet on passive sync; explicit actions report errors cleanly
    }
  }, [apiFetch, supported, user]);

  useEffect(() => {
    syncSubscriptionStatus();
  }, [syncSubscriptionStatus]);

  const enableNotifications = useCallback(async (): Promise<boolean> => {
    setStatusError(null);
    if (!supported) {
      setStatusError(
        'Push notifications are not supported in this browser. On iOS, install this app to your Home Screen first.'
      );
      return false;
    }
    if (!user) {
      setStatusError('Please sign in to enable notifications.');
      return false;
    }

    setIsSubscribing(true);
    try {
      const result = await Notification.requestPermission();
      setPermission(result);

      if (result === 'denied') {
        setStatusError(
          'Notification permission was blocked. Please allow notifications in your browser site settings.'
        );
        return false;
      }
      if (result !== 'granted') {
        setStatusError('Notification permission was dismissed.');
        return false;
      }

      const registration = await navigator.serviceWorker.ready;
      const keyRes = await apiFetch('/api/push/vapid-public-key');
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok || !keyData.publicKey) {
        throw new Error(
          keyData.error || 'Unable to load push notification key from server.'
        );
      }

      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        const appKey = urlBase64ToUint8Array(keyData.publicKey);
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey.buffer as ArrayBuffer,
        });
      }

      const saveRes = await apiFetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      const saveData = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) {
        throw new Error(
          saveData.error || 'Unable to save push subscription.'
        );
      }

      setIsSubscribed(true);
      await syncSubscriptionStatus();
      return true;
    } catch (err: unknown) {
      setStatusError(
        err instanceof Error
          ? err.message
          : 'Unable to enable push notifications.'
      );
      return false;
    } finally {
      setIsSubscribing(false);
    }
  }, [apiFetch, supported, syncSubscriptionStatus, user]);

  const disableNotifications = useCallback(async (): Promise<void> => {
    setStatusError(null);
    if (!supported) return;
    setIsSubscribing(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await apiFetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        }).catch(() => undefined);
        await subscription.unsubscribe();
      }
      setIsSubscribed(false);
      await syncSubscriptionStatus();
    } catch (err: unknown) {
      setStatusError(
        err instanceof Error
          ? err.message
          : 'Unable to disable push notifications.'
      );
    } finally {
      setIsSubscribing(false);
    }
  }, [apiFetch, supported, syncSubscriptionStatus]);

  const sendTestNotification = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
  }> => {
    setStatusError(null);
    try {
      const res = await apiFetch('/api/push/test', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || 'Unable to send test notification.';
        setStatusError(msg);
        return { ok: false, error: msg };
      }
      return { ok: true };
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Unable to send test notification.';
      setStatusError(msg);
      return { ok: false, error: msg };
    }
  }, [apiFetch]);

  return {
    supported,
    permission,
    isSubscribed,
    isSubscribing,
    activeSubscriptionCount,
    statusError,
    enableNotifications,
    disableNotifications,
    sendTestNotification,
    syncSubscriptionStatus,
  };
}
