import React, { useEffect, useState } from 'react';
import {
  FileAudio,
  Loader2,
  Mic,
  Play,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { RecordingItem } from '../types/studio';
import { parseJsonResponse } from '../utils/httpResponse';

interface AudioRecordingItemProps {
  recording: RecordingItem;
  hasExistingTranscript: boolean;
  onChanged: () => Promise<void>;
}

export const AudioRecordingItem: React.FC<AudioRecordingItemProps> = ({
  recording,
  hasExistingTranscript,
  onChanged,
}) => {
  const { apiFetch } = useAuth();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  const handleLoadPlayback = async () => {
    if (blobUrl) return;
    setIsLoadingAudio(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/recordings/${recording.id}/audio`);
      if (!res.ok) {
        const errData = await parseJsonResponse<{ error?: string }>(
          res,
          'Unable to load audio stream.'
        ).catch((e) => ({ error: e instanceof Error ? e.message : 'Unable to load audio stream.' }));
        throw new Error(errData.error || 'Unable to load audio stream.');
      }
      const blob = await res.blob();
      setBlobUrl(URL.createObjectURL(blob));
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to play recording.'
      );
    } finally {
      setIsLoadingAudio(false);
    }
  };

  const handleTranscribe = async (
    mode: 'append' | 'replace' = 'replace',
    overwrite = false
  ) => {
    setIsTranscribing(true);
    setErrorMsg(null);
    setConfirmOverwrite(false);
    try {
      const res = await apiFetch(`/api/recordings/${recording.id}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mergeMode: mode,
          confirmOverwrite: overwrite,
          async: true,
        }),
      });
      if (res.status === 409) {
        setConfirmOverwrite(true);
        return;
      }
      const startData = await parseJsonResponse<{
        transcript?: unknown;
      }>(res, 'Transcription failed.');

      if (!startData.transcript) {
        const startedAt = Date.now();
        while (Date.now() - startedAt < 8 * 60 * 1000) {
          await new Promise((r) => setTimeout(r, 1200));
          const statusRes = await apiFetch(
            `/api/recordings/${recording.id}/status`
          );
          const statusData = await parseJsonResponse<{
            recording: RecordingItem;
          }>(statusRes, 'Unable to check transcription status.');
          if (
            statusData.recording.status === 'transcribed' ||
            statusData.recording.transcriptionStatus === 'completed'
          ) {
            break;
          }
          if (
            statusData.recording.status === 'error' ||
            statusData.recording.transcriptionStatus === 'error'
          ) {
            throw new Error(
              statusData.recording.errorMessage || 'Transcription failed.'
            );
          }
        }
      }
      await onChanged();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to transcribe recording.'
      );
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/recordings/${recording.id}`, {
        method: 'DELETE',
      });
      await parseJsonResponse(res, 'Unable to delete recording.');
      await onChanged();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to delete recording.'
      );
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
            {recording.sourceType === 'microphone' ? (
              <Mic className="h-4 w-4" />
            ) : (
              <FileAudio className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
              {recording.title}
            </p>
            <p className="font-mono-tabular text-xs text-slate-500 dark:text-slate-400">
              {recording.sourceType === 'microphone' ? 'Microphone' : 'Uploaded'} ·{' '}
              {(recording.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB ·{' '}
              {Math.round(recording.durationSeconds)}s · Status:{' '}
              <span
                className={
                  recording.status === 'transcribed'
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : recording.status === 'error'
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-indigo-600 dark:text-indigo-400'
                }
              >
                {recording.status}
              </span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!blobUrl && (
            <button
              type="button"
              disabled={isLoadingAudio}
              onClick={handleLoadPlayback}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {isLoadingAudio ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Play Audio
            </button>
          )}

          <button
            type="button"
            disabled={isTranscribing}
            onClick={() => {
              if (hasExistingTranscript) setConfirmOverwrite(true);
              else handleTranscribe('replace', false);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {isTranscribing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {isTranscribing
              ? 'Transcribing...'
              : recording.status === 'transcribed'
                ? 'Re-transcribe'
                : 'Transcribe'}
          </button>

          <button
            type="button"
            disabled={isDeleting}
            onClick={() => setConfirmDelete(true)}
            className="rounded-lg p-1.5 text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
            title="Delete audio"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      {blobUrl && (
        <div className="mt-3">
          <audio controls src={blobUrl} className="w-full" />
        </div>
      )}

      {recording.status === 'error' && recording.errorMessage && (
        <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">
          {recording.errorMessage}
        </p>
      )}

      {errorMsg && (
        <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">
          {errorMsg}
        </p>
      )}

      {confirmOverwrite && (
        <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100">
          <p className="font-medium">
            This script already contains text. Append the new transcription to preserve existing text, or replace the transcript?
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleTranscribe('append', false)}
              className="rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-700"
            >
              Append to Script
            </button>
            <button
              type="button"
              onClick={() => handleTranscribe('replace', true)}
              className="rounded-md bg-amber-700 px-3 py-1 font-medium text-white hover:bg-amber-800"
            >
              Replace Transcript
            </button>
            <button
              type="button"
              onClick={() => setConfirmOverwrite(false)}
              className="rounded-md border border-amber-400 px-3 py-1 font-medium"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="mt-3 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-100">
          <p className="font-medium">
            Permanently delete this audio file from storage?
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={handleDelete}
              className="rounded-md bg-rose-600 px-3 py-1 font-medium text-white"
            >
              Delete File
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-md border border-rose-400 px-3 py-1 font-medium"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
