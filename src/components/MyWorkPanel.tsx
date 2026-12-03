import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BellOff,
  BellRing,
  Calendar,
  CalendarClock,
  CheckCircle2,
  Circle,
  Clock,
  Edit3,
  Loader2,
  Plus,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { parseJsonResponse } from '../utils/httpResponse';
import {
  REMINDER_OFFSET_OPTIONS,
  WorkReminderItem,
  WorkTaskItem,
} from '../types/studio';

function getTodayIstDate(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getDefaultIstTime(): string {
  const istNow = new Date(Date.now() + 60 * 60 * 1000);
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(istNow);
  return formatted;
}

function formatOffsetLabel(offsetMinutes: number): string {
  const match = REMINDER_OFFSET_OPTIONS.find(
    (o) => o.minutes === offsetMinutes
  );
  if (match) return match.label;
  if (offsetMinutes === 0) return 'At task time';
  return `${offsetMinutes} min before`;
}

function formatIstTimestamp(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function formatDisplayDate(dateStr: string): string {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const utc = new Date(Date.UTC(y, m - 1, d, 6, 30, 0));
  return utc.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatDisplayTime(timeStr: string): string {
  if (!timeStr) return '';
  const [hh, mm] = timeStr.split(':').map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return timeStr;
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const hour12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${hour12}:${String(mm).padStart(2, '0')} ${suffix} IST`;
}

type WorkFilterStatus = 'all' | 'pending' | 'upcoming' | 'overdue' | 'completed';

function isTaskOverdue(task: WorkTaskItem, nowMs: number): boolean {
  if (task.status === 'completed') return false;
  const dueMs = new Date(task.dueAt).getTime();
  return !Number.isNaN(dueMs) && dueMs < nowMs;
}

function isTaskUpcoming(task: WorkTaskItem, nowMs: number): boolean {
  if (task.status === 'completed') return false;
  const dueMs = new Date(task.dueAt).getTime();
  return !Number.isNaN(dueMs) && dueMs >= nowMs;
}

interface MyWorkPanelProps {
  embedded?: boolean;
}

export const MyWorkPanel: React.FC<MyWorkPanelProps> = ({
  embedded = false,
}) => {
  const { apiFetch } = useAuth();
  const {
    supported: pushSupported,
    permission: pushPermission,
    isSubscribed,
    isSubscribing,
    statusError: pushError,
    enableNotifications,
    disableNotifications,
    sendTestNotification,
  } = usePushNotifications();

  const [tasks, setTasks] = useState<WorkTaskItem[]>([]);
  const [notifications, setNotifications] = useState<WorkReminderItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [isSendingTest, setIsSendingTest] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Modal state for Add / Edit / Reschedule Work
  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'add' | 'edit' | 'reschedule'>('add');
  const [editingTask, setEditingTask] = useState<WorkTaskItem | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [dueDateDraft, setDueDateDraft] = useState(getTodayIstDate);
  const [dueTimeDraft, setDueTimeDraft] = useState(getDefaultIstTime);
  const [selectedOffsets, setSelectedOffsets] = useState<number[]>([0, 15]);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<WorkFilterStatus>('all');

  useEffect(() => {
    const ticker = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(ticker);
  }, []);

  const loadWork = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/work');
      const data = await parseJsonResponse<{
        tasks?: WorkTaskItem[];
        notifications?: WorkReminderItem[];
      }>(res, 'Unable to load My Work tasks.');
      setTasks(Array.isArray(data.tasks) ? data.tasks : []);
      setNotifications(
        Array.isArray(data.notifications) ? data.notifications : []
      );
      setNowMs(Date.now());
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to load My Work tasks.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    loadWork();
  }, [loadWork]);

  // Periodically refresh delivery statuses while user has pending notifications
  useEffect(() => {
    const hasPending = notifications.some(
      (n) => n.status === 'pending' || n.status === 'processing'
    );
    if (!hasPending) return;
    const timer = window.setInterval(() => {
      loadWork();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [notifications, loadWork]);

  const openAddModal = () => {
    setModalMode('add');
    setEditingTask(null);
    setTitleDraft('');
    setDescriptionDraft('');
    setDueDateDraft(getTodayIstDate());
    setDueTimeDraft(getDefaultIstTime());
    setSelectedOffsets([0, 15]);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (
    task: WorkTaskItem,
    mode: 'edit' | 'reschedule' = 'edit'
  ) => {
    setModalMode(mode);
    setEditingTask(task);
    setTitleDraft(task.title);
    setDescriptionDraft(task.description || '');
    setDueDateDraft(
      mode === 'reschedule' && isTaskOverdue(task, Date.now())
        ? getTodayIstDate()
        : task.dueDate
    );
    setDueTimeDraft(
      mode === 'reschedule' && isTaskOverdue(task, Date.now())
        ? getDefaultIstTime()
        : task.dueTime
    );
    setSelectedOffsets(
      Array.isArray(task.reminderOffsets) ? task.reminderOffsets : [0]
    );
    setFormError(null);
    setModalOpen(true);
  };

  const toggleOffset = (minutes: number) => {
    setSelectedOffsets((prev) =>
      prev.includes(minutes)
        ? prev.filter((m) => m !== minutes)
        : [...prev, minutes].sort((a, b) => a - b)
    );
  };

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const cleanTitle = titleDraft.trim();
    if (!cleanTitle) {
      setFormError('Please enter a Work Title.');
      return;
    }
    if (!dueDateDraft || !dueTimeDraft) {
      setFormError('Please select both a Due Date and Due Time.');
      return;
    }

    setIsSaving(true);
    try {
      const endpoint = editingTask ? `/api/work/${editingTask.id}` : '/api/work';
      const method = editingTask ? 'PATCH' : 'POST';
      const res = await apiFetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: cleanTitle,
          description: descriptionDraft.trim(),
          dueDate: dueDateDraft,
          dueTime: dueTimeDraft,
          reminderOffsets: selectedOffsets,
        }),
      });
      await parseJsonResponse(res, 'Unable to save work task.');

      setModalOpen(false);
      setNoticeMsg(
        modalMode === 'reschedule'
          ? 'Task rescheduled and reminders updated (Asia/Kolkata).'
          : editingTask
            ? 'Work task and scheduled reminders updated.'
            : 'Work task saved and reminders scheduled (Asia/Kolkata).'
      );
      window.setTimeout(() => setNoticeMsg(null), 4000);
      await loadWork();
    } catch (err: unknown) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to save work task.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleComplete = async (task: WorkTaskItem) => {
    setBusyTaskId(task.id);
    setErrorMsg(null);
    const nextStatus = task.status === 'completed' ? 'pending' : 'completed';
    try {
      const res = await apiFetch(`/api/work/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      await parseJsonResponse(res, 'Unable to update work status.');
      await loadWork();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to update work status.'
      );
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    setBusyTaskId(taskId);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/work/${taskId}`, {
        method: 'DELETE',
      });
      await parseJsonResponse(res, 'Unable to delete work task.');
      setConfirmDeleteId(null);
      await loadWork();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to delete work task.'
      );
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleTestPush = async () => {
    setIsSendingTest(true);
    setNoticeMsg(null);
    const result = await sendTestNotification();
    setIsSendingTest(false);
    if (result.ok) {
      setNoticeMsg('Test push notification sent to this device.');
      window.setTimeout(() => setNoticeMsg(null), 4000);
    }
  };

  const pendingCount = tasks.filter((t) => t.status === 'pending').length;
  const upcomingCount = tasks.filter((t) => isTaskUpcoming(t, nowMs)).length;
  const overdueCount = tasks.filter((t) => isTaskOverdue(t, nowMs)).length;
  const completedCount = tasks.filter((t) => t.status === 'completed').length;

  const filteredTasks = tasks.filter((t) => {
    if (filterStatus === 'pending') return t.status === 'pending';
    if (filterStatus === 'upcoming') return isTaskUpcoming(t, nowMs);
    if (filterStatus === 'overdue') return isTaskOverdue(t, nowMs);
    if (filterStatus === 'completed') return t.status === 'completed';
    return true;
  });

  return (
    <div className={embedded ? 'space-y-5' : 'mx-auto max-w-6xl space-y-5'}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          {embedded ? (
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Personal Work &amp; Task Schedule
            </h2>
          ) : (
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              My Work
            </h1>
          )}
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Track pending, upcoming, overdue, and completed tasks with custom
            push reminders in Asia/Kolkata time.
          </p>
        </div>

        <button
          type="button"
          onClick={openAddModal}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          Add New Work
        </button>
      </div>

      {/* Push Notification Status Banner */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                pushPermission === 'granted' && isSubscribed
                  ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400'
                  : pushPermission === 'denied'
                    ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400'
                    : 'bg-indigo-50 text-indigo-600 dark:bg-indigo-950/50 dark:text-indigo-400'
              }`}
            >
              {pushPermission === 'granted' && isSubscribed ? (
                <BellRing className="h-4 w-4" />
              ) : pushPermission === 'denied' ? (
                <BellOff className="h-4 w-4" />
              ) : (
                <Bell className="h-4 w-4" />
              )}
            </div>
            <div>
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {!pushSupported
                  ? 'Push Notifications Not Supported on This Browser'
                  : pushPermission === 'granted' && isSubscribed
                    ? 'Push Notifications Active'
                    : pushPermission === 'denied'
                      ? 'Push Notifications Blocked in Browser Settings'
                      : 'Enable Device Push Notifications'}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                {!pushSupported
                  ? 'Use Chrome, Edge, Firefox, or install this PWA to your Home Screen on mobile to receive background task alerts.'
                  : pushPermission === 'granted' && isSubscribed
                    ? 'You will receive scheduled reminders for your My Work tasks even when this tab is in the background.'
                    : pushPermission === 'denied'
                      ? 'Notifications were blocked for this site. Open your browser site settings and allow Notifications to receive scheduled reminders.'
                      : 'Allow browser notifications so scheduled reminders fire automatically on time.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {pushSupported &&
              (pushPermission !== 'granted' || !isSubscribed) && (
                <button
                  type="button"
                  disabled={isSubscribing || pushPermission === 'denied'}
                  onClick={enableNotifications}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40 whitespace-nowrap"
                >
                  {isSubscribing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Bell className="h-3.5 w-3.5" />
                  )}
                  Enable Push Notifications
                </button>
              )}

            {pushSupported && pushPermission === 'granted' && isSubscribed && (
              <>
                <button
                  type="button"
                  disabled={isSendingTest}
                  onClick={handleTestPush}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {isSendingTest ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  Test Notification
                </button>
                <button
                  type="button"
                  disabled={isSubscribing}
                  onClick={disableNotifications}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  Turn Off
                </button>
              </>
            )}
          </div>
        </div>

        {pushError && (
          <p className="mt-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
            {pushError}
          </p>
        )}
      </div>

      {noticeMsg && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          {noticeMsg}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {errorMsg}
        </div>
      )}

      {/* Filter Tabs: All, Pending, Upcoming, Overdue, Completed */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setFilterStatus('all')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            filterStatus === 'all'
              ? 'bg-indigo-600 text-white'
              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
          }`}
        >
          All ({tasks.length})
        </button>
        <button
          type="button"
          onClick={() => setFilterStatus('pending')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            filterStatus === 'pending'
              ? 'bg-indigo-600 text-white'
              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
          }`}
        >
          Pending ({pendingCount})
        </button>
        <button
          type="button"
          onClick={() => setFilterStatus('upcoming')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            filterStatus === 'upcoming'
              ? 'bg-indigo-600 text-white'
              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
          }`}
        >
          Upcoming ({upcomingCount})
        </button>
        <button
          type="button"
          onClick={() => setFilterStatus('overdue')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            filterStatus === 'overdue'
              ? 'bg-rose-600 text-white'
              : 'border border-slate-200 bg-white text-rose-700 hover:bg-rose-50 dark:border-slate-700 dark:bg-slate-900 dark:text-rose-400 dark:hover:bg-rose-950/30'
          }`}
        >
          Overdue ({overdueCount})
        </button>
        <button
          type="button"
          onClick={() => setFilterStatus('completed')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            filterStatus === 'completed'
              ? 'bg-emerald-600 text-white'
              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
          }`}
        >
          Completed ({completedCount})
        </button>
      </div>

      {/* Tasks List */}
      {isLoading ? (
        <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-14 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-600" />
          Loading work schedule...
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            {tasks.length === 0
              ? 'No work tasks scheduled yet'
              : `No ${filterStatus} tasks found`}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Add a new work item with a due date, time, and push reminders.
          </p>
          {tasks.length === 0 && (
            <button
              type="button"
              onClick={openAddModal}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Add New Work
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredTasks.map((task) => {
            const taskNotifs = notifications.filter(
              (n) => n.workTaskId === task.id
            );
            const isCompleted = task.status === 'completed';
            const overdue = isTaskOverdue(task, nowMs);
            const upcoming = isTaskUpcoming(task, nowMs);

            return (
              <div
                key={task.id}
                className={`rounded-xl border p-5 transition-colors ${
                  isCompleted
                    ? 'border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900/60'
                    : overdue
                      ? 'border-rose-200 bg-white dark:border-rose-900/70 dark:bg-slate-900'
                      : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <button
                      type="button"
                      disabled={busyTaskId === task.id}
                      onClick={() => handleToggleComplete(task)}
                      title={
                        isCompleted
                          ? 'Reopen task'
                          : 'Mark task as completed'
                      }
                      className={`mt-0.5 shrink-0 rounded-full p-0.5 transition-colors ${
                        isCompleted
                          ? 'text-emerald-600 hover:text-emerald-700 dark:text-emerald-400'
                          : 'text-slate-400 hover:text-indigo-600 dark:text-slate-500'
                      }`}
                    >
                      {isCompleted ? (
                        <CheckCircle2 className="h-5 w-5" />
                      ) : (
                        <Circle className="h-5 w-5" />
                      )}
                    </button>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3
                          className={`text-sm font-semibold ${
                            isCompleted
                              ? 'text-slate-500 line-through dark:text-slate-400'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {task.title}
                        </h3>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                            isCompleted
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                          }`}
                        >
                          {isCompleted ? 'Completed' : 'Pending'}
                        </span>
                        {overdue && (
                          <span className="inline-flex items-center gap-1 rounded bg-rose-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
                            <AlertCircle className="h-2.5 w-2.5" />
                            Overdue
                          </span>
                        )}
                        {upcoming && (
                          <span className="rounded bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                            Upcoming
                          </span>
                        )}
                      </div>

                      {task.description && (
                        <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600 dark:text-slate-300">
                          {task.description}
                        </p>
                      )}

                      <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                          <Calendar className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                          {formatDisplayDate(task.dueDate)}
                        </span>
                        <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                          <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                          {formatDisplayTime(task.dueTime)}
                        </span>
                      </div>

                      {/* Reminder Schedules & Delivery Statuses */}
                      {taskNotifs.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                          {taskNotifs.map((n) => (
                            <span
                              key={n.id}
                              title={`Scheduled for ${formatIstTimestamp(n.scheduledFor)}${n.errorMessage ? ` — ${n.errorMessage}` : ''}`}
                              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium ${
                                n.status === 'sent'
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                                  : n.status === 'pending' ||
                                      n.status === 'processing'
                                    ? 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-300'
                                    : n.status === 'failed'
                                      ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300'
                                      : 'border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
                              }`}
                            >
                              <Bell className="h-3 w-3" />
                              <span>{formatOffsetLabel(n.offsetMinutes)}</span>
                              <span className="opacity-75">
                                ·{' '}
                                {n.status === 'past_skipped'
                                  ? 'time passed'
                                  : n.status}
                              </span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!isCompleted && (
                      <button
                        type="button"
                        disabled={busyTaskId === task.id}
                        onClick={() => openEditModal(task, 'reschedule')}
                        title="Reschedule task date and time"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <CalendarClock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                        <span className="hidden sm:inline">Reschedule</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyTaskId === task.id}
                      onClick={() => openEditModal(task, 'edit')}
                      title="Edit work"
                      className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <Edit3 className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={busyTaskId === task.id}
                      onClick={() => setConfirmDeleteId(task.id)}
                      title="Delete work"
                      className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:hover:bg-rose-950/40"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {confirmDeleteId === task.id && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-100">
                    <span className="font-medium">
                      Delete this work item and cancel its scheduled reminders?
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busyTaskId === task.id}
                        onClick={() => handleDeleteTask(task.id)}
                        className="rounded-md bg-rose-600 px-2.5 py-1 font-medium text-white hover:bg-rose-700"
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-md border border-rose-300 px-2.5 py-1 font-medium"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Edit / Reschedule Work Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                {modalMode === 'reschedule'
                  ? 'Reschedule Work Task'
                  : editingTask
                    ? 'Edit Work Task'
                    : 'Add New Work'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-md p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveTask} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Work Title *
                </label>
                <input
                  type="text"
                  required
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  placeholder="e.g., Finalize Malayalam narration audio"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Work Description
                </label>
                <textarea
                  rows={3}
                  value={descriptionDraft}
                  onChange={(e) => setDescriptionDraft(e.target.value)}
                  placeholder="Notes, deliverables, or client submission details..."
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Due Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={dueDateDraft}
                    onChange={(e) => setDueDateDraft(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Due Time (Asia/Kolkata) *
                  </label>
                  <input
                    type="time"
                    required
                    value={dueTimeDraft}
                    onChange={(e) => setDueTimeDraft(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Reminder Options (Multiple Allowed)
                </label>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {REMINDER_OFFSET_OPTIONS.map((opt) => {
                    const checked = selectedOffsets.includes(opt.minutes);
                    return (
                      <label
                        key={opt.minutes}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-xs transition-colors ${
                          checked
                            ? 'border-indigo-500 bg-indigo-50/70 font-medium text-indigo-800 dark:border-indigo-600 dark:bg-indigo-950/50 dark:text-indigo-200'
                            : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOffset(opt.minutes)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {pushSupported && pushPermission === 'default' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2.5 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
                  <span>Enable device notifications to receive these reminders.</span>
                  <button
                    type="button"
                    disabled={isSubscribing}
                    onClick={enableNotifications}
                    className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                  >
                    {isSubscribing ? 'Enabling...' : 'Enable Now'}
                  </button>
                </div>
              )}

              {formError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {modalMode === 'reschedule'
                    ? 'Save New Schedule'
                    : editingTask
                      ? 'Save Changes'
                      : 'Save Work'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
