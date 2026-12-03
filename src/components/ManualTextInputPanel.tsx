import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Edit3,
  FileText,
  Film,
  Keyboard,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { auth } from '../lib/firebase';
import {
  LANGUAGE_OPTIONS,
  LanguageMode,
  PLATFORM_OPTIONS,
  PlatformFormat,
  ProjectSummary,
  ProjectWorkspaceData,
} from '../types/studio';
import { parseJsonResponse } from '../utils/httpResponse';
import {
  buildScriptDraftKey,
  readLocalScriptDraft,
  removeLocalScriptDraft,
  writeLocalScriptDraft,
} from '../utils/scriptDraftStorage';

interface ManualTextInputPanelProps {
  projects: ProjectSummary[];
  onRefresh: () => Promise<void>;
  onNavigateScenes?: (projectId: string) => void;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const AUTO_SAVE_DEBOUNCE_MS = 400;

function detectManualLanguageLabel(text: string, fallback: string): string {
  const hasMl = /[\u0D00-\u0D7F]/.test(text);
  const hasEn = /[A-Za-z]/.test(text);
  if (hasMl && hasEn) return 'Mixed Malayalam + English';
  if (hasMl) return 'Malayalam';
  if (hasEn) return 'English';
  return fallback;
}

function countParagraphs(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean).length;
}

export const ManualTextInputPanel: React.FC<ManualTextInputPanelProps> = ({
  projects,
  onRefresh,
  onNavigateScenes,
}) => {
  const { apiFetch, user } = useAuth();

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null
  );
  const [titleDraft, setTitleDraft] = useState('');
  const [languageMode, setLanguageMode] = useState<LanguageMode>('auto');
  const [platformFormat, setPlatformFormat] =
    useState<PlatformFormat>('youtube_video');

  const [scriptText, setScriptText] = useState('');
  const [isEditing, setIsEditing] = useState(true);
  const [isLoadingProject, setIsLoadingProject] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveErrorDetail, setSaveErrorDetail] = useState<string | null>(null);
  const [isFormatting, setIsFormatting] = useState(false);
  const [formatSuccessMsg, setFormatSuccessMsg] = useState<string | null>(null);
  const [draftRecoveredMsg, setDraftRecoveredMsg] = useState<string | null>(
    null
  );
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const skipNextFetchForProjectIdRef = useRef<string | null>(null);

  // Monotonic revision + serialized single-flight queue refs (zero duplicate creation or lost keystrokes)
  const selectedProjectIdRef = useRef<string | null>(null);
  const titleDraftRef = useRef('');
  const languageModeRef = useRef<LanguageMode>('auto');
  const platformFormatRef = useRef<PlatformFormat>('youtube_video');
  const scriptTextRef = useRef('');
  const editRevisionRef = useRef(0);
  const savedRevisionRef = useRef(0);
  const inFlightSaveRef = useRef<Promise<string | null> | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);

  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId;
  }, [selectedProjectId]);

  useEffect(() => {
    titleDraftRef.current = titleDraft;
  }, [titleDraft]);

  useEffect(() => {
    languageModeRef.current = languageMode;
  }, [languageMode]);

  useEffect(() => {
    platformFormatRef.current = platformFormat;
  }, [platformFormat]);

  useEffect(() => {
    scriptTextRef.current = scriptText;
  }, [scriptText]);

  const persistLocalDraft = useCallback(
    (dirty: boolean, projIdOverride?: string | null) => {
      const targetProj =
        projIdOverride !== undefined
          ? projIdOverride
          : selectedProjectIdRef.current;
      const key = buildScriptDraftKey('manual', user?.uid, targetProj);
      writeLocalScriptDraft(key, {
        projectId: targetProj,
        transcriptId: null,
        title: titleDraftRef.current,
        languageMode: languageModeRef.current,
        platformFormat: platformFormatRef.current,
        finalText: scriptTextRef.current,
        formattedText: scriptTextRef.current,
        dirty,
        updatedAt: Date.now(),
      });
    },
    [user?.uid]
  );

  // Restore local unsaved draft for a new manual script session on mount
  useEffect(() => {
    if (selectedProjectIdRef.current) return;
    const key = buildScriptDraftKey('manual', user?.uid, null);
    const localDraft = readLocalScriptDraft(key);
    const recoveredBody = (
      localDraft?.formattedText ||
      localDraft?.finalText ||
      ''
    ).trim();
    if (localDraft?.dirty && recoveredBody) {
      titleDraftRef.current = localDraft.title;
      scriptTextRef.current = localDraft.formattedText || localDraft.finalText;
      setTitleDraft(localDraft.title);
      setScriptText(localDraft.formattedText || localDraft.finalText);
      if (
        ['auto', 'ml', 'en', 'mixed'].includes(localDraft.languageMode)
      ) {
        const lang = localDraft.languageMode as LanguageMode;
        languageModeRef.current = lang;
        setLanguageMode(lang);
      }
      if (localDraft.platformFormat) {
        const plat = localDraft.platformFormat as PlatformFormat;
        platformFormatRef.current = plat;
        setPlatformFormat(plat);
      }
      editRevisionRef.current += 1;
      setIsEditing(true);
      setDraftRecoveredMsg(
        'Recovered unsaved script draft from your previous session and syncing to database...'
      );
    }
  }, [user?.uid]);

  useEffect(() => {
    if (!selectedProjectId) return;
    if (skipNextFetchForProjectIdRef.current === selectedProjectId) {
      skipNextFetchForProjectIdRef.current = null;
      return;
    }

    let cancelled = false;
    setIsLoadingProject(true);
    setErrorMsg(null);
    setFormatSuccessMsg(null);
    setDraftRecoveredMsg(null);

    (async () => {
      try {
        const res = await apiFetch(`/api/projects/${selectedProjectId}`);
        const data = await parseJsonResponse<ProjectWorkspaceData>(
          res,
          'Unable to load selected script.'
        );
        if (cancelled) return;

        const dbTitle = data.project.title || '';
        const dbLang = data.project.languageMode || 'auto';
        const dbPlatform = data.project.platformFormat || 'youtube_video';
        const dbText =
          data.transcript?.formattedText || data.transcript?.finalText || '';
        const dbUpdatedMs = data.transcript?.updatedAt
          ? new Date(data.transcript.updatedAt).getTime()
          : data.project.updatedAt
            ? new Date(data.project.updatedAt).getTime()
            : 0;

        const draftKey = buildScriptDraftKey(
          'manual',
          user?.uid,
          selectedProjectId
        );
        const localDraft = readLocalScriptDraft(draftKey);
        const localText =
          localDraft?.formattedText || localDraft?.finalText || '';

        if (
          localDraft?.dirty &&
          localDraft.updatedAt > dbUpdatedMs &&
          localText !== dbText
        ) {
          titleDraftRef.current = localDraft.title || dbTitle;
          scriptTextRef.current = localText;
          languageModeRef.current = dbLang;
          platformFormatRef.current = dbPlatform;
          setTitleDraft(localDraft.title || dbTitle);
          setLanguageMode(dbLang);
          setPlatformFormat(dbPlatform);
          setScriptText(localText);
          setIsEditing(true);
          editRevisionRef.current += 1;
          savedRevisionRef.current = 0;
          setSaveStatus('idle');
          setDraftRecoveredMsg(
            'Restored newer offline edits from local storage and syncing now.'
          );
        } else {
          titleDraftRef.current = dbTitle;
          scriptTextRef.current = dbText;
          languageModeRef.current = dbLang;
          platformFormatRef.current = dbPlatform;
          setTitleDraft(dbTitle);
          setLanguageMode(dbLang);
          setPlatformFormat(dbPlatform);
          setScriptText(dbText);
          setIsEditing(!dbText);
          editRevisionRef.current = 0;
          savedRevisionRef.current = 0;
          setSaveStatus(dbText ? 'saved' : 'idle');
          setSaveErrorDetail(null);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Unable to load selected script.'
          );
        }
      } finally {
        if (!cancelled) {
          setIsLoadingProject(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [apiFetch, selectedProjectId, user?.uid]);

  const executeSerializedSave = useCallback(
    async (options: {
      exitEditMode?: boolean;
      isAutoSave?: boolean;
      keepalive?: boolean;
    }): Promise<string | null> => {
      // Wait for any in-flight save (prevents duplicate POST /api/manual-script races)
      if (inFlightSaveRef.current) {
        await inFlightSaveRef.current.catch(() => null);
      }

      const run = async (): Promise<string | null> => {
        const snapshotRevision = editRevisionRef.current;
        const snapshotProjId = selectedProjectIdRef.current;
        const snapshotTitle = titleDraftRef.current;
        const snapshotLang = languageModeRef.current;
        const snapshotPlatform = platformFormatRef.current;
        const snapshotText = scriptTextRef.current;
        const snapshotTrimmed = snapshotText.trim();

        if (!snapshotProjId && !snapshotTrimmed) {
          if (!options.isAutoSave) {
            setErrorMsg('Please type your script text before saving.');
          }
          return null;
        }

        setSaveStatus('saving');
        setSaveErrorDetail(null);
        if (!options.isAutoSave) {
          setErrorMsg(null);
        }

        try {
          const res = await apiFetch('/api/manual-script', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            keepalive: Boolean(options.keepalive),
            body: JSON.stringify({
              projectId: snapshotProjId || undefined,
              title: snapshotTitle.trim() || undefined,
              languageMode: snapshotLang,
              platformFormat: snapshotPlatform,
              text: snapshotText,
              formattedText: snapshotText,
            }),
          });
          const data = await parseJsonResponse<{
            projectId: string;
            transcript?: { formattedText?: string; finalText?: string };
          }>(res, 'Unable to save manual script.');

          const savedProjId = data.projectId;
          if (savedProjId && savedProjId !== selectedProjectIdRef.current) {
            removeLocalScriptDraft(
              buildScriptDraftKey('manual', user?.uid, null)
            );
            skipNextFetchForProjectIdRef.current = savedProjId;
            selectedProjectIdRef.current = savedProjId;
            setSelectedProjectId(savedProjId);
          }

          if (snapshotRevision > savedRevisionRef.current) {
            savedRevisionRef.current = snapshotRevision;
          }
          retryAttemptRef.current = 0;

          // Only apply server-normalized text if user hasn't typed newer characters while saving
          if (
            options.exitEditMode &&
            data.transcript &&
            editRevisionRef.current === snapshotRevision
          ) {
            const nextSavedText =
              data.transcript.formattedText || data.transcript.finalText || '';
            scriptTextRef.current = nextSavedText;
            setScriptText(nextSavedText);
            setIsEditing(false);
          }

          const hasMoreEdits = editRevisionRef.current > savedRevisionRef.current;
          persistLocalDraft(hasMoreEdits, savedProjId);

          if (hasMoreEdits) {
            // Immediately sync characters typed while request was in flight
            setSaveStatus('saving');
            window.setTimeout(() => {
              executeSerializedSave({ isAutoSave: true });
            }, 60);
          } else {
            setSaveStatus('saved');
            setDraftRecoveredMsg(null);
          }

          if (!snapshotProjId || !options.isAutoSave) {
            await onRefresh();
          }
          return savedProjId;
        } catch (err: unknown) {
          const message =
            err instanceof Error
              ? err.message
              : 'Unable to save manual script.';
          setSaveStatus('error');
          setSaveErrorDetail(message);
          persistLocalDraft(true, selectedProjectIdRef.current);
          if (!options.isAutoSave) {
            setErrorMsg(message);
          }
          return selectedProjectIdRef.current;
        }
      };

      const promise = run().finally(() => {
        if (inFlightSaveRef.current === promise) {
          inFlightSaveRef.current = null;
        }
      });
      inFlightSaveRef.current = promise;
      return promise;
    },
    [apiFetch, onRefresh, persistLocalDraft, user?.uid]
  );

  const flushPendingSaveSync = useCallback(
    (useKeepalive = true) => {
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (editRevisionRef.current <= savedRevisionRef.current) return;
      persistLocalDraft(true, selectedProjectIdRef.current);

      if (
        useKeepalive &&
        auth.currentUser &&
        (selectedProjectIdRef.current || scriptTextRef.current.trim())
      ) {
        void executeSerializedSave({ isAutoSave: true, keepalive: true });
      }
    },
    [executeSerializedSave, persistLocalDraft]
  );

  const handleSelectProject = async (nextId: string | null) => {
    // Flush current script edits before switching to another project
    if (editRevisionRef.current > savedRevisionRef.current) {
      await executeSerializedSave({ isAutoSave: true });
    }
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    skipNextFetchForProjectIdRef.current = null;
    setErrorMsg(null);
    setFormatSuccessMsg(null);
    setDraftRecoveredMsg(null);
    setSaveErrorDetail(null);

    if (!nextId) {
      selectedProjectIdRef.current = null;
      titleDraftRef.current = '';
      languageModeRef.current = 'auto';
      platformFormatRef.current = 'youtube_video';
      scriptTextRef.current = '';
      editRevisionRef.current = 0;
      savedRevisionRef.current = 0;

      setSelectedProjectId(null);
      setTitleDraft('');
      setLanguageMode('auto');
      setPlatformFormat('youtube_video');
      setScriptText('');
      setIsEditing(true);
      setSaveStatus('idle');
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return;
    }
    setSelectedProjectId(nextId);
  };

  const trimmedText = scriptText.trim();
  const wordCount = trimmedText
    ? trimmedText.split(/\s+/).filter(Boolean).length
    : 0;
  const paragraphCount = countParagraphs(scriptText);
  const detectedLanguage = detectManualLanguageLabel(scriptText, languageMode);

  const scheduleDebouncedAutoSave = useCallback(() => {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
    }
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      if (editRevisionRef.current > savedRevisionRef.current) {
        void executeSerializedSave({ exitEditMode: false, isAutoSave: true });
      }
    }, AUTO_SAVE_DEBOUNCE_MS);
  }, [executeSerializedSave]);

  const markManualDirtyAndScheduleSave = useCallback(() => {
    editRevisionRef.current += 1;
    persistLocalDraft(true, selectedProjectIdRef.current);
    setSaveErrorDetail(null);
    setFormatSuccessMsg(null);
    scheduleDebouncedAutoSave();
  }, [persistLocalDraft, scheduleDebouncedAutoSave]);

  const handleTextChange = (val: string) => {
    scriptTextRef.current = val;
    setScriptText(val);
    setErrorMsg(null);
    markManualDirtyAndScheduleSave();
  };

  const handleEdit = () => {
    setIsEditing(true);
    setErrorMsg(null);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleClear = () => {
    scriptTextRef.current = '';
    setScriptText('');
    setIsEditing(true);
    setErrorMsg(null);
    setFormatSuccessMsg(null);
    if (selectedProjectIdRef.current) {
      markManualDirtyAndScheduleSave();
    } else {
      editRevisionRef.current = 0;
      savedRevisionRef.current = 0;
      removeLocalScriptDraft(buildScriptDraftKey('manual', user?.uid, null));
      setSaveStatus('idle');
    }
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  // Automatic exponential-backoff retry when a background save fails
  useEffect(() => {
    if (saveStatus !== 'error') return;
    const delay = Math.min(12000, 2500 * Math.pow(2, retryAttemptRef.current));
    retryAttemptRef.current = Math.min(retryAttemptRef.current + 1, 3);
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      if (
        (typeof navigator === 'undefined' || navigator.onLine) &&
        editRevisionRef.current > savedRevisionRef.current
      ) {
        void executeSerializedSave({ isAutoSave: true });
      }
    }, delay);
    return () => {
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [executeSerializedSave, saveStatus]);

  // Sync automatically when browser reconnects or tab/page hides/unmounts
  useEffect(() => {
    const handleOnline = () => {
      if (editRevisionRef.current > savedRevisionRef.current) {
        retryAttemptRef.current = 0;
        void executeSerializedSave({ isAutoSave: true });
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSaveSync(true);
      }
    };
    const handlePageHide = () => {
      flushPendingSaveSync(true);
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
      }
      flushPendingSaveSync(true);
    };
  }, [executeSerializedSave, flushPendingSaveSync]);

  const handleSave = () => {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    return executeSerializedSave({ exitEditMode: true, isAutoSave: false });
  };

  const handleRetrySave = () => {
    retryAttemptRef.current = 0;
    void executeSerializedSave({ exitEditMode: false, isAutoSave: false });
  };

  const handleFormatScript = async () => {
    if (!trimmedText) {
      setErrorMsg('Please type your script text before formatting.');
      return;
    }

    setFormatSuccessMsg(null);
    setErrorMsg(null);

    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    let targetProjId = selectedProjectIdRef.current;
    if (!targetProjId || editRevisionRef.current > savedRevisionRef.current) {
      targetProjId = await executeSerializedSave({
        exitEditMode: false,
        isAutoSave: false,
      });
      if (!targetProjId) return;
    }

    setIsFormatting(true);
    try {
      const res = await apiFetch(`/api/projects/${targetProjId}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: scriptTextRef.current,
          title: titleDraftRef.current.trim() || undefined,
        }),
      });
      const data = await parseJsonResponse<{
        transcript?: { formattedText?: string; finalText?: string };
        detectedFormat?: string;
      }>(res, 'Formatting failed.');

      if (data.transcript) {
        const nextFormatted =
          data.transcript.formattedText || data.transcript.finalText || '';
        scriptTextRef.current = nextFormatted;
        setScriptText(nextFormatted);
        editRevisionRef.current += 1;
        savedRevisionRef.current = editRevisionRef.current;
        persistLocalDraft(false, targetProjId);
        setSaveStatus('saved');
      }
      setIsEditing(false);
      setFormatSuccessMsg(
        `Script formatted professionally${
          data.detectedFormat ? ` (${data.detectedFormat.replace('_', ' ')})` : ''
        } and saved.`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Script formatting failed due to an unexpected error.'
      );
    } finally {
      setIsFormatting(false);
    }
  };

  const handleCopy = async () => {
    if (!scriptText) return;
    await navigator.clipboard.writeText(scriptText);
    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 1800);
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Manual Text Input
          </h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Type scripts manually using your keyboard without recording audio.
            Supports long text and multiple paragraphs.
          </p>
        </div>

        {projects.length > 0 && (
          <select
            value={selectedProjectId || ''}
            onChange={(e) => handleSelectProject(e.target.value || null)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            <option value="">+ Start New Manual Script</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                Edit: {p.title}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Script Metadata & Status Card */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
              <Keyboard className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {selectedProjectId
                  ? titleDraft || 'Manual Script'
                  : 'New Manual Script'}
              </h2>
              <p className="font-mono-tabular mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {wordCount} words · {paragraphCount} paragraphs ·{' '}
                {detectedLanguage}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedProjectId && onNavigateScenes && (
              <button
                type="button"
                onClick={() => onNavigateScenes(selectedProjectId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <Film className="h-3.5 w-3.5" />
                Scene Manager
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 dark:border-slate-800 sm:grid-cols-3">
          <input
            type="text"
            value={titleDraft}
            onChange={(e) => {
              const nextTitle = e.target.value;
              titleDraftRef.current = nextTitle;
              setTitleDraft(nextTitle);
              if (selectedProjectIdRef.current || scriptTextRef.current.trim()) {
                markManualDirtyAndScheduleSave();
              } else {
                persistLocalDraft(false, null);
              }
            }}
            placeholder="Script title (optional)"
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
          <select
            value={languageMode}
            onChange={(e) => {
              const nextLang = e.target.value as LanguageMode;
              languageModeRef.current = nextLang;
              setLanguageMode(nextLang);
              if (selectedProjectIdRef.current || scriptTextRef.current.trim()) {
                markManualDirtyAndScheduleSave();
              }
            }}
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            value={platformFormat}
            onChange={(e) => {
              const nextPlat = e.target.value as PlatformFormat;
              platformFormatRef.current = nextPlat;
              setPlatformFormat(nextPlat);
              if (selectedProjectIdRef.current || scriptTextRef.current.trim()) {
                markManualDirtyAndScheduleSave();
              }
            }}
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            {PLATFORM_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {draftRecoveredMsg && (
          <div
            role="status"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <span>{draftRecoveredMsg}</span>
            <button
              type="button"
              onClick={() => setDraftRecoveredMsg(null)}
              className="rounded px-2 py-0.5 text-[11px] font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40"
            >
              Dismiss
            </button>
          </div>
        )}

        {formatSuccessMsg && (
          <div
            role="status"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
          >
            <span>{formatSuccessMsg}</span>
            <button
              type="button"
              onClick={() => setFormatSuccessMsg(null)}
              className="rounded px-2 py-0.5 text-[11px] font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
            >
              Dismiss
            </button>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
          >
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="rounded px-2 py-0.5 text-[11px] font-medium hover:bg-rose-100 dark:hover:bg-rose-900/40"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Text Editor Card */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
            <FileText className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span>
              {isEditing ? 'Script Editor (Multi-Paragraph)' : 'Saved Script'}
            </span>

            {saveStatus === 'saving' && (
              <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                Saving...
              </span>
            )}
            {saveStatus === 'saved' && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                <Check className="h-3 w-3" />
                All changes saved
              </span>
            )}
            {saveStatus === 'error' && (
              <button
                type="button"
                onClick={handleRetrySave}
                title={saveErrorDetail || 'Click to retry saving'}
                className="inline-flex items-center gap-1 rounded bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-100 dark:bg-rose-950/60 dark:text-rose-300 dark:hover:bg-rose-900/60"
              >
                <AlertCircle className="h-3 w-3" />
                Save failed – Retry
                <RefreshCw className="h-2.5 w-2.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleEdit}
              className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                isEditing
                  ? 'border-indigo-200 bg-indigo-50/70 text-indigo-700 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Edit3 className="h-3.5 w-3.5" />
              Edit
            </button>

            <button
              type="button"
              disabled={!scriptText || isLoadingProject}
              onClick={handleClear}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear
            </button>

            <button
              type="button"
              disabled={isFormatting || !trimmedText || isLoadingProject}
              onClick={handleFormatScript}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300 whitespace-nowrap"
            >
              {isFormatting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {isFormatting ? 'Formatting...' : 'Format Script'}
            </button>

            <button
              type="button"
              disabled={!scriptText || isLoadingProject}
              onClick={handleCopy}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Copy className="h-3.5 w-3.5" />
              {copiedNotice ? 'Copied' : 'Copy'}
            </button>

            <button
              type="button"
              disabled={
                saveStatus === 'saving' ||
                isLoadingProject ||
                (!trimmedText && !selectedProjectId)
              }
              onClick={handleSave}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40 whitespace-nowrap"
            >
              {saveStatus === 'saving' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {saveStatus === 'saving' ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>

        {isLoadingProject ? (
          <div className="mt-4 flex min-h-[380px] items-center justify-center rounded-lg bg-slate-50/70 text-xs text-slate-500 dark:bg-slate-950/60 dark:text-slate-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-600" />
            Loading script...
          </div>
        ) : isEditing ? (
          <textarea
            ref={textareaRef}
            rows={16}
            value={scriptText}
            onChange={(e) => handleTextChange(e.target.value)}
            onBlur={() => {
              if (editRevisionRef.current > savedRevisionRef.current) {
                flushPendingSaveSync(false);
                void executeSerializedSave({ isAutoSave: true });
              }
            }}
            placeholder="Type your script here..."
            className="malayalam-prose mt-4 min-h-[380px] w-full resize-y rounded-lg border border-slate-200 bg-slate-50 p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
        ) : (
          <div
            onClick={handleEdit}
            title="Click to edit"
            className="malayalam-prose mt-4 min-h-[380px] max-h-[600px] cursor-text overflow-y-auto whitespace-pre-wrap rounded-lg bg-slate-50/70 p-4 text-[15px] leading-relaxed text-slate-900 dark:bg-slate-950/60 dark:text-slate-100"
          >
            {scriptText || (
              <span className="text-slate-400 dark:text-slate-500">
                Type your script here...
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
