import { useCallback, useEffect, useState } from 'react';
import {
  claimDueLocalReminders,
  markLocalReminderSent,
} from '../lib/scriptoDb';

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

function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

function isPushApiSupported(): boolean {
  return (
    isNotificationSupported() &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

async function showBrowserNotification(payload: {
  title: string;
  body: string;
  url: string;
  tag: string;
}): Promise<boolean> {
  if (!isNotificationSupported() || Notification.permission !== 'granted') {
    return false;
  }

  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.ready;
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification(payload.title, {
          body: payload.body,
          icon: '/api/branding/logo',
          badge: '/api/branding/logo',
          tag: payload.tag,
          requireInteraction: true,
          data: { url: payload.url },
        });
        return true;
      }
    }
  } catch {
    // Fall through to standard Notification constructor
  }

  try {
    const n = new Notification(payload.title, {
      body: payload.body,
      icon: '/api/branding/logo',
      tag: payload.tag,
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

export function usePushNotifications() {
  const [supported] = useState<boolean>(() => isNotificationSupported());
  const [permission, setPermission] = useState<PushPermissionState>(() =>
    isNotificationSupported() ? Notification.permission : 'unsupported'
  );
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isSubscribing, setIsSubscribing] = useState(false);
  const [activeSubscriptionCount, setActiveSubscriptionCount] = useState(0);
  const [statusError, setStatusError] = useState<string | null>(null);

  const syncSubscriptionStatus = useCallback(async () => {
    if (!supported) {
      setPermission('unsupported');
      setIsSubscribed(false);
      setActiveSubscriptionCount(0);
      return;
    }

    const currentPerm = Notification.permission;
    setPermission(currentPerm);

    if (currentPerm !== 'granted') {
      setIsSubscribed(false);
      setActiveSubscriptionCount(0);
      return;
    }

    if (!isPushApiSupported()) {
      setIsSubscribed(true);
      setActiveSubscriptionCount(1);
      return;
    }

    try {
      const registration = await navigator.serviceWorker.ready;
      let browserSub = await registration.pushManager.getSubscription();
      if (!browserSub) {
        const keyRes = await fetch('/api/push/vapid-public-key');
        if (keyRes.ok) {
          const { publicKey } = await keyRes.json();
          if (publicKey) {
            const appKey = urlBase64ToUint8Array(publicKey);
            browserSub = await registration.pushManager
              .subscribe({
                userVisibleOnly: true,
                applicationServerKey: appKey.buffer as ArrayBuffer,
              })
              .catch(() => null);
          }
        }
      }
      setIsSubscribed(Boolean(browserSub) || currentPerm === 'granted');
      setActiveSubscriptionCount(browserSub ? 1 : currentPerm === 'granted' ? 1 : 0);
    } catch {
      setIsSubscribed(currentPerm === 'granted');
      setActiveSubscriptionCount(currentPerm === 'granted' ? 1 : 0);
    }
  }, [supported]);

  useEffect(() => {
    syncSubscriptionStatus();
  }, [syncSubscriptionStatus]);

  // Background in-browser scheduler for local IndexedDB work & script deadline reminders
  useEffect(() => {
    if (!supported || permission !== 'granted') return;

    let cancelled = false;
    const checkDueReminders = async () => {
      if (cancelled || Notification.permission !== 'granted') return;
      try {
        const dueItems = await claimDueLocalReminders();
        for (const entry of dueItems) {
          const shown = await showBrowserNotification({
            title: entry.item.title,
            body: entry.item.body,
            url: entry.item.targetUrl || '/?section=scripts&tab=work',
            tag: entry.item.dedupeKey || entry.item.id,
          });
          if (shown) {
            await markLocalReminderSent(entry.store, entry.item);
          }
        }
      } catch {
        // Ignore transient IndexedDB read errors
      }
    };

    const initialTimer = window.setTimeout(checkDueReminders, 2000);
    const intervalId = window.setInterval(checkDueReminders, 15_000);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
    };
  }, [permission, supported]);

  const enableNotifications = useCallback(async (): Promise<boolean> => {
    setStatusError(null);
    if (!supported) {
      setStatusError(
        'Push notifications are not supported in this browser. On iOS, install this app to your Home Screen first.'
      );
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

      if (isPushApiSupported()) {
        try {
          const registration = await navigator.serviceWorker.ready;
          const keyRes = await fetch('/api/push/vapid-public-key');
          const keyData = await keyRes.json().catch(() => ({}));
          if (keyRes.ok && keyData.publicKey) {
            const existingSub = await registration.pushManager.getSubscription();
            if (!existingSub) {
              const appKey = urlBase64ToUint8Array(keyData.publicKey);
              await registration.pushManager
                .subscribe({
                  userVisibleOnly: true,
                  applicationServerKey: appKey.buffer as ArrayBuffer,
                })
                .catch(() => null);
            }
          }
        } catch {
          // Local Notification API remains active even if PushManager registration is unavailable
        }
      }

      setIsSubscribed(true);
      setActiveSubscriptionCount(1);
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
  }, [supported, syncSubscriptionStatus]);

  const disableNotifications = useCallback(async (): Promise<void> => {
    setStatusError(null);
    if (!supported) return;
    setIsSubscribing(true);
    try {
      if (isPushApiSupported()) {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) {
          await subscription.unsubscribe().catch(() => undefined);
        }
      }
      setIsSubscribed(false);
      setActiveSubscriptionCount(0);
    } catch (err: unknown) {
      setStatusError(
        err instanceof Error
          ? err.message
          : 'Unable to disable push notifications.'
      );
    } finally {
      setIsSubscribing(false);
    }
  }, [supported]);

  const sendTestNotification = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
  }> => {
    setStatusError(null);
    if (!supported || Notification.permission !== 'granted') {
      const msg =
        'Notification permission is not enabled yet. Click Enable Notifications first.';
      setStatusError(msg);
      return { ok: false, error: msg };
    }

    try {
      if (isPushApiSupported()) {
        const registration = await navigator.serviceWorker.ready;
        const sub = await registration.pushManager.getSubscription();
        if (sub) {
          const res = await fetch('/api/push/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subscription: sub.toJSON() }),
          });
          if (res.ok) {
            return { ok: true };
          }
        }
      }

      const shown = await showBrowserNotification({
        title: 'Scripto',
        body: 'Notifications are active on this browser for your scheduled tasks and script deadlines.',
        url: '/?section=scripts&tab=work',
        tag: `test-${Date.now()}`,
      });

      if (!shown) {
        const msg = 'Unable to send test notification.';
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
  }, [supported]);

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
