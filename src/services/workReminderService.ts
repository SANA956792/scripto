import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { workReminders, workTasks } from '../db/schema.ts';
import {
  sendPushPayloadToUser,
  VALID_REMINDER_OFFSETS,
} from './pushNotificationService.ts';

let isWorkTickRunning = false;

export function formatOffsetLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return 'now';
  if (offsetMinutes === 60) return 'in 1 hour';
  return `in ${offsetMinutes} minutes`;
}

export async function cancelWorkTaskReminders(
  userId: string,
  taskId: string
): Promise<void> {
  await db
    .update(workReminders)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(
      and(
        eq(workReminders.userId, userId),
        eq(workReminders.workTaskId, taskId),
        eq(workReminders.status, 'pending')
      )
    );
}

export async function syncWorkTaskReminders(params: {
  userId: string;
  task: typeof workTasks.$inferSelect;
}): Promise<void> {
  const { userId, task } = params;

  await cancelWorkTaskReminders(userId, task.id);

  if (task.status === 'completed') {
    return;
  }

  const uniqueOffsets = Array.from(
    new Set(
      (task.reminderOffsets || []).filter((n) =>
        (VALID_REMINDER_OFFSETS as readonly number[]).includes(n)
      )
    )
  ).sort((a, b) => b - a);

  const nowMs = Date.now();
  const dueMs = task.dueAt.getTime();
  const dueIso = task.dueAt.toISOString();

  for (const offset of uniqueOffsets) {
    const scheduledFor = new Date(dueMs - offset * 60_000);
    const dedupeKey = `work:${task.id}:${dueIso}:${offset}`;
    const isPast = scheduledFor.getTime() <= nowMs;

    const body =
      offset === 0
        ? `"${task.title}" is due now (${task.dueDate} at ${task.dueTime} IST).`
        : `"${task.title}" is due ${formatOffsetLabel(offset)} (${task.dueDate} at ${task.dueTime} IST).`;

    if (isPast) {
      await db
        .insert(workReminders)
        .values({
          userId,
          workTaskId: task.id,
          dedupeKey,
          offsetMinutes: offset,
          title: 'Work Task Reminder',
          body,
          targetUrl: '/?section=scripts&tab=work',
          scheduledFor,
          status: 'past_skipped',
          attempts: 0,
          errorMessage: 'Selected reminder time was already in the past.',
        })
        .onConflictDoNothing({ target: workReminders.dedupeKey });
      continue;
    }

    await db
      .insert(workReminders)
      .values({
        userId,
        workTaskId: task.id,
        dedupeKey,
        offsetMinutes: offset,
        title: 'Work Task Reminder',
        body,
        targetUrl: '/?section=scripts&tab=work',
        scheduledFor,
        status: 'pending',
        attempts: 0,
        errorMessage: '',
      })
      .onConflictDoUpdate({
        target: workReminders.dedupeKey,
        set: {
          title: 'Work Task Reminder',
          body,
          scheduledFor,
          status: sql`CASE WHEN ${workReminders.status} = 'sent' THEN 'sent' ELSE 'pending' END`,
          errorMessage: '',
          updatedAt: new Date(),
        },
      });
  }
}

export async function listWorkReminders(userId: string, workTaskId?: string) {
  if (workTaskId) {
    return db
      .select()
      .from(workReminders)
      .where(
        and(
          eq(workReminders.userId, userId),
          eq(workReminders.workTaskId, workTaskId)
        )
      )
      .orderBy(asc(workReminders.scheduledFor));
  }

  return db
    .select()
    .from(workReminders)
    .where(eq(workReminders.userId, userId))
    .orderBy(asc(workReminders.scheduledFor));
}

export async function processDueWorkReminders(): Promise<void> {
  if (isWorkTickRunning) return;
  isWorkTickRunning = true;

  try {
    const claimedResult = await db.execute(sql`
      UPDATE work_reminders
      SET status = 'processing',
          attempts = attempts + 1,
          updated_at = NOW()
      WHERE id IN (
        SELECT id
        FROM work_reminders
        WHERE status = 'pending'
          AND scheduled_for <= NOW()
        ORDER BY scheduled_for ASC
        LIMIT 25
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, user_id, work_task_id, dedupe_key, title, body, target_url;
    `);

    const rows = (claimedResult.rows || []) as Array<{
      id: string;
      user_id: string;
      work_task_id: string;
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
          url: row.target_url || '/?section=scripts&tab=work',
          tag: row.dedupe_key,
          notificationId: row.id,
        });

        if (result.sentCount > 0) {
          await db
            .update(workReminders)
            .set({
              status: 'sent',
              sentAt: new Date(),
              errorMessage: '',
              updatedAt: new Date(),
            })
            .where(eq(workReminders.id, row.id));
        } else {
          const failureReason =
            result.errors.join('; ') ||
            'No active browser push subscription available.';
          await db
            .update(workReminders)
            .set({
              status: 'failed',
              errorMessage: failureReason.slice(0, 400),
              updatedAt: new Date(),
            })
            .where(eq(workReminders.id, row.id));
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : 'Unexpected push send error.';
        await db
          .update(workReminders)
          .set({
            status: 'failed',
            errorMessage: msg.slice(0, 400),
            updatedAt: new Date(),
          })
          .where(eq(workReminders.id, row.id));
      }
    }
  } catch (err) {
    console.error('Work reminder scheduler tick error:', err);
  } finally {
    isWorkTickRunning = false;
  }
}
