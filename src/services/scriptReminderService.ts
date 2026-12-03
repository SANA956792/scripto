import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { projects, scriptReminders } from '../db/schema.ts';
import {
  kolkataDateTimeToUtc,
  sendPushPayloadToUser,
  subtractDaysFromDateStr,
} from './pushNotificationService.ts';

let isScriptTickRunning = false;

/**
 * Computes the scheduled reminder UTC timestamp:
 * 1 day before `selectedDate` at 09:00 AM Asia/Kolkata.
 */
export function computeScriptDeadlineReminderUtc(selectedDate: string): Date {
  const dayBefore = subtractDaysFromDateStr(selectedDate, 1);
  return kolkataDateTimeToUtc(dayBefore, '09:00');
}

export async function cancelScriptDeadlineReminders(
  userId: string,
  projectId: string
): Promise<void> {
  await db
    .update(scriptReminders)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(
      and(
        eq(scriptReminders.userId, userId),
        eq(scriptReminders.projectId, projectId),
        eq(scriptReminders.status, 'pending')
      )
    );
}

export async function scheduleScriptDeadlineReminder(params: {
  userId: string;
  projectId: string;
  projectTitle: string;
  selectedDate: string;
}): Promise<{
  reminderScheduledAt: Date | null;
  reminderStatus: 'scheduled' | 'past_skipped';
}> {
  const { userId, projectId, projectTitle, selectedDate } = params;

  // Cancel any prior pending reminder for this script (e.g. when completion date changes)
  await cancelScriptDeadlineReminders(userId, projectId);

  const reminderUtc = computeScriptDeadlineReminderUtc(selectedDate);
  if (reminderUtc.getTime() <= Date.now()) {
    return {
      reminderScheduledAt: null,
      reminderStatus: 'past_skipped',
    };
  }

  const dedupeKey = `script:${projectId}:${selectedDate}:1day`;
  const cleanTitle = (projectTitle || 'Accepted Script').trim();
  const body = `Reminder: "${cleanTitle}" is scheduled for completion tomorrow (${selectedDate}).`;
  const now = new Date();

  await db
    .insert(scriptReminders)
    .values({
      userId,
      projectId,
      selectedDate,
      dedupeKey,
      title: 'Script Deadline Reminder',
      body,
      targetUrl: '/?section=scripts&tab=scripts',
      scheduledFor: reminderUtc,
      status: 'pending',
      attempts: 0,
      errorMessage: '',
    })
    .onConflictDoUpdate({
      target: scriptReminders.dedupeKey,
      set: {
        selectedDate,
        title: 'Script Deadline Reminder',
        body,
        scheduledFor: reminderUtc,
        status: sql`CASE WHEN ${scriptReminders.status} = 'sent' THEN 'sent' ELSE 'pending' END`,
        errorMessage: '',
        updatedAt: now,
      },
    });

  return {
    reminderScheduledAt: reminderUtc,
    reminderStatus: 'scheduled',
  };
}

export async function listScriptReminders(userId: string) {
  return db
    .select()
    .from(scriptReminders)
    .where(eq(scriptReminders.userId, userId))
    .orderBy(desc(scriptReminders.scheduledFor))
    .limit(50);
}

export async function processDueScriptReminders(): Promise<void> {
  if (isScriptTickRunning) return;
  isScriptTickRunning = true;

  try {
    const claimedResult = await db.execute(sql`
      UPDATE script_reminders
      SET status = 'processing',
          attempts = attempts + 1,
          updated_at = NOW()
      WHERE id IN (
        SELECT id
        FROM script_reminders
        WHERE status = 'pending'
          AND scheduled_for <= NOW()
        ORDER BY scheduled_for ASC
        LIMIT 25
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, user_id, project_id, dedupe_key, title, body, target_url;
    `);

    const rows = (claimedResult.rows || []) as Array<{
      id: string;
      user_id: string;
      project_id: string;
      dedupe_key: string;
      title: string;
      body: string;
      target_url: string;
    }>;

    for (const row of rows) {
      try {
        const result = await sendPushPayloadToUser(row.user_id, {
          title: row.title,
          body: row.body,
          url: row.target_url || '/?section=scripts&tab=scripts',
          tag: row.dedupe_key,
          notificationId: row.id,
        });

        if (result.sentCount > 0) {
          await db
            .update(scriptReminders)
            .set({
              status: 'sent',
              sentAt: new Date(),
              errorMessage: '',
              updatedAt: new Date(),
            })
            .where(eq(scriptReminders.id, row.id));

          await db
            .update(projects)
            .set({ reminderStatus: 'sent', updatedAt: new Date() })
            .where(
              and(
                eq(projects.id, row.project_id),
                eq(projects.reminderStatus, 'scheduled')
              )
            );
        } else {
          const failureReason =
            result.errors.join('; ') ||
            'No active browser push subscription available.';
          await db
            .update(scriptReminders)
            .set({
              status: 'failed',
              errorMessage: failureReason.slice(0, 400),
              updatedAt: new Date(),
            })
            .where(eq(scriptReminders.id, row.id));

          await db
            .update(projects)
            .set({ reminderStatus: 'failed', updatedAt: new Date() })
            .where(
              and(
                eq(projects.id, row.project_id),
                eq(projects.reminderStatus, 'scheduled')
              )
            );
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : 'Unexpected push send error.';
        await db
          .update(scriptReminders)
          .set({
            status: 'failed',
            errorMessage: msg.slice(0, 400),
            updatedAt: new Date(),
          })
          .where(eq(scriptReminders.id, row.id));
      }
    }
  } catch (err) {
    console.error('Script reminder scheduler tick error:', err);
  } finally {
    isScriptTickRunning = false;
  }
}
