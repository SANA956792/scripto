import * as webpush from 'web-push';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { appConfig, pushSubscriptions } from '../db/schema.ts';
import { processDueScriptReminders } from './scriptReminderService.ts';
import { processDueWorkReminders } from './workReminderService.ts';

export const KOLKATA_TZ = 'Asia/Kolkata';
export const VALID_REMINDER_OFFSETS = [0, 5, 15, 30, 60] as const;

let cachedVapid: {
  publicKey: string;
  privateKey: string;
  subject: string;
} | null = null;

let schedulerTimer: NodeJS.Timeout | null = null;

export function isValidDateStr(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidTimeStr(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  const [hh, mm] = value.split(':').map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

/**
 * Converts a calendar date ('YYYY-MM-DD') and 24-hour time ('HH:MM') in Asia/Kolkata (+05:30)
 * into an exact UTC Date.
 */
export function kolkataDateTimeToUtc(dateStr: string, timeStr: string): Date {
  if (!isValidDateStr(dateStr) || !isValidTimeStr(timeStr)) {
    throw new Error('Invalid date or time format.');
  }
  const parsed = new Date(`${dateStr}T${timeStr}:00+05:30`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Unable to parse Asia/Kolkata date/time.');
  }
  return parsed;
}

export function subtractDaysFromDateStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function getTodayKolkataDateStr(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: KOLKATA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export async function ensureVapidKeys(): Promise<{
  publicKey: string;
  privateKey: string;
  subject: string;
}> {
  if (cachedVapid) {
    return cachedVapid;
  }

  const subject =
    process.env.VAPID_SUBJECT?.trim() ||
    'mailto:notifications@voicescript.studio';
  const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();

  if (envPublic && envPrivate) {
    webpush.setVapidDetails(subject, envPublic, envPrivate);
    cachedVapid = { publicKey: envPublic, privateKey: envPrivate, subject };
    return cachedVapid;
  }

  const existing = await db
    .select()
    .from(appConfig)
    .where(inArray(appConfig.key, ['vapid_public_key', 'vapid_private_key']));

  let publicKey = existing.find((r) => r.key === 'vapid_public_key')?.value;
  let privateKey = existing.find((r) => r.key === 'vapid_private_key')?.value;

  if (!publicKey || !privateKey) {
    const generated = webpush.generateVAPIDKeys();
    await db
      .insert(appConfig)
      .values([
        { key: 'vapid_public_key', value: generated.publicKey },
        { key: 'vapid_private_key', value: generated.privateKey },
      ])
      .onConflictDoNothing({ target: appConfig.key });

    const reloaded = await db
      .select()
      .from(appConfig)
      .where(inArray(appConfig.key, ['vapid_public_key', 'vapid_private_key']));
    publicKey = reloaded.find((r) => r.key === 'vapid_public_key')?.value;
    privateKey = reloaded.find((r) => r.key === 'vapid_private_key')?.value;
  }

  if (!publicKey || !privateKey) {
    throw new Error('Unable to initialize Web Push VAPID keys.');
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  cachedVapid = { publicKey, privateKey, subject };
  return cachedVapid;
}

export interface BrowserPushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export async function upsertPushSubscription(
  userId: string,
  sub: BrowserPushSubscriptionPayload,
  userAgent: string
) {
  const [saved] = await db
    .insert(pushSubscriptions)
    .values({
      userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      userAgent: userAgent.slice(0, 300),
      isActive: true,
      lastError: '',
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent: userAgent.slice(0, 300),
        isActive: true,
        lastError: '',
        updatedAt: new Date(),
      },
    })
    .returning();
  return saved;
}

export async function deactivatePushSubscription(
  userId: string,
  endpoint: string
) {
  await db
    .update(pushSubscriptions)
    .set({ isActive: false, updatedAt: new Date() })
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.endpoint, endpoint)
      )
    );
}

export async function sendPushPayloadToUser(
  userId: string,
  payload: {
    title: string;
    body: string;
    url: string;
    tag: string;
    notificationId?: string;
  }
): Promise<{
  sentCount: number;
  activeSubscriptions: number;
  errors: string[];
}> {
  await ensureVapidKeys();

  const subs = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.isActive, true)
      )
    );

  if (subs.length === 0) {
    return {
      sentCount: 0,
      activeSubscriptions: 0,
      errors: ['No active push subscription registered on this browser.'],
    };
  }

  let sentCount = 0;
  const errors: string[] = [];

  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        },
        JSON.stringify(payload),
        {
          TTL: 60 * 60 * 24,
          urgency: 'high',
        }
      );
      sentCount += 1;
      if (sub.lastError) {
        await db
          .update(pushSubscriptions)
          .set({ lastError: '', updatedAt: new Date() })
          .where(eq(pushSubscriptions.id, sub.id));
      }
    } catch (err: unknown) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      const errMsg =
        err instanceof Error ? err.message : 'Push delivery failed.';
      errors.push(errMsg);

      // 404 or 410 means the browser subscription expired or was revoked
      if (statusCode === 404 || statusCode === 410) {
        await db
          .update(pushSubscriptions)
          .set({
            isActive: false,
            lastError: `Subscription expired (${statusCode}).`,
            updatedAt: new Date(),
          })
          .where(eq(pushSubscriptions.id, sub.id));
      } else {
        await db
          .update(pushSubscriptions)
          .set({
            lastError: errMsg.slice(0, 300),
            updatedAt: new Date(),
          })
          .where(eq(pushSubscriptions.id, sub.id));
      }
    }
  }

  return {
    sentCount,
    activeSubscriptions: subs.length,
    errors,
  };
}

export function startNotificationScheduler(): void {
  if (schedulerTimer) return;
  // Initialize VAPID keys early and run initial independent reminder checks shortly after boot
  ensureVapidKeys().catch((err) => {
    console.error('Failed to initialize VAPID keys on boot:', err);
  });

  const runIndependentTicks = () => {
    processDueScriptReminders().catch((err) => {
      console.error('Script reminder tick failed:', err);
    });
    processDueWorkReminders().catch((err) => {
      console.error('Work reminder tick failed:', err);
    });
  };

  setTimeout(runIndependentTicks, 3000);
  schedulerTimer = setInterval(runIndependentTicks, 15_000);
}
