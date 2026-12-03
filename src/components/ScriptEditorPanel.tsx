import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  Copy,
  Loader2,
  RotateCcw,
  Save,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { CorrectionItem, TranscriptItem } from '../types/studio';

interface ScriptEditorPanelProps {
  projectId: string;
  transcript: TranscriptItem | null;
  corrections: CorrectionItem[];
  onUpdated: () => Promise<void>;
}

const CATEGORY_LABELS: Record<string, string> = {
  malayalam_spelling: 'Malayalam Spelling',
  english_spelling: 'English Spelling',
  grammar: 'Grammar',
  punctuation: 'Punctuation',
  paragraph: 'Paragraph Break',
  spacing: 'Spacing',
  alignment: 'Alignment',
  uncertain_malayalam: 'Uncertain Malayalam Word',
};

export const ScriptEditorPanel: React.FC<ScriptEditorPanelProps> = ({
  projectId,
  transcript,
  corrections,
  onUpdated,
}) => {
  const { apiFetch } = useAuth();
  const [activeTab, setActiveTab] = useState<
    'original' | 'corrections' | 'final'
  >('corrections');
  const [finalDraft, setFinalDraft] = useState(transcript?.finalText || '');
  const [isProofreading, setIsProofreading] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [busyCorrectionId, setBusyCorrectionId] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setFinalDraft(transcript?.finalText || '');
  }, [transcript?.finalText, transcript?.id]);

  if (!transcript) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
        <p className="text-base font-medium text-slate-900 dark:text-slate-100">
          No transcript generated for this script yet
        </p>
        <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
          Record voice or upload an audio file above and click Transcribe to
          populate your Original Transcript.
        </p>
      </div>
    );
  }

  const pendingCount = corrections.filter((c) => c.status === 'pending').length;
  const acceptedCount = corrections.filter((c) => c.status === 'accepted').length;
  const uncertainCount = corrections.filter((c) => c.isUncertain).length;

  const handleRunProofread = async () => {
    setIsProofreading(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/projects/${projectId}/proofread`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Proofreading failed.');
      await onUpdated();
      setActiveTab('corrections');
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to proofread script.'
      );
    } finally {
      setIsProofreading(false);
    }
  };

  const handleSingleDecision = async (
    correctionId: string,
    status: 'accepted' | 'rejected' | 'pending'
  ) => {
    setBusyCorrectionId(correctionId);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/corrections/${correctionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to update correction.');
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to apply correction.'
      );
    } finally {
      setBusyCorrectionId(null);
    }
  };

  const handleBulkAction = async (
    action: 'accept_all' | 'reject_all' | 'restore_original'
  ) => {
    setBusyCorrectionId('bulk');
    setErrorMsg(null);
    try {
      const res = await apiFetch(
        `/api/projects/${projectId}/corrections/bulk`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Bulk action failed.');
      setConfirmRestoreOpen(false);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to update corrections.'
      );
    } finally {
      setBusyCorrectionId(null);
    }
  };

  const handleSaveManualDraft = async () => {
    setIsSavingDraft(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/transcripts/${transcript.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ finalText: finalDraft }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to save script.');
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to save manual edits.'
      );
    } finally {
      setIsSavingDraft(false);
    }
  };

  const handleCopy = async (text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 1800);
  };

  return (
    <div className="space-y-4">
      {/* Editor Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setActiveTab('original')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'original'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            1. Original Transcript
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('corrections')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'corrections'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            2. Suggested Corrections ({corrections.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('final')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'final'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            3. Final Script
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isProofreading}
            onClick={handleRunProofread}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {isProofreading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {corrections.length > 0 ? 'Re-check Spelling & Grammar' : 'Check Spelling & Grammar'}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* VIEW 1: Original Transcript (Read-Only, Permanent) */}
      {activeTab === 'original' && (
        <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Original Spoken Transcript (Preserved Verbatim)
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Detected language: {transcript.detectedLanguage} ·{' '}
                <span className="tabular-nums">{transcript.wordCount}</span> words ·
                Locked against overwriting
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleCopy(transcript.originalText)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Copy className="h-3.5 w-3.5" />
              {copiedNotice ? 'Copied' : 'Copy Original'}
            </button>
          </div>
          <div className="malayalam-prose mt-5 whitespace-pre-wrap text-[15px] text-slate-800 dark:text-slate-200">
            {transcript.originalText}
          </div>
        </div>
      )}

      {/* VIEW 2: Suggested Corrections */}
      {activeTab === 'corrections' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-7">
            <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Live Script Preview
                </h3>
                <span className="font-mono-tabular text-xs text-slate-500 dark:text-slate-400">
                  {acceptedCount} accepted · {pendingCount} pending
                  {uncertainCount > 0 ? ` · ${uncertainCount} flagged` : ''}
                </span>
              </div>
              <div className="malayalam-prose mt-4 whitespace-pre-wrap text-[15px] text-slate-800 dark:text-slate-200">
                {transcript.finalText}
              </div>
            </div>
          </div>

          <div className="space-y-3 lg:col-span-5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Lossless Review Controls
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={corrections.length === 0 || busyCorrectionId !== null}
                  onClick={() => handleBulkAction('accept_all')}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  Accept All
                </button>
                <button
                  type="button"
                  disabled={corrections.length === 0 || busyCorrectionId !== null}
                  onClick={() => handleBulkAction('reject_all')}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  Reject All
                </button>
                <button
                  type="button"
                  disabled={busyCorrectionId !== null}
                  onClick={() => setConfirmRestoreOpen(true)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restore Original
                </button>
              </div>
            </div>

            {confirmRestoreOpen && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100">
                <p className="font-medium">
                  Restore the Final Script back to the exact Original Transcript?
                </p>
                <p className="mt-1 text-amber-800 dark:text-amber-200">
                  Manual edits in the Final Script will be replaced with the preserved original text.
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleBulkAction('restore_original')}
                    className="rounded-md bg-amber-700 px-3 py-1 font-medium text-white hover:bg-amber-800"
                  >
                    Confirm Restore
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRestoreOpen(false)}
                    className="rounded-md border border-amber-400 px-3 py-1 font-medium hover:bg-amber-100 dark:hover:bg-amber-900/50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {corrections.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-800 dark:bg-slate-900">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No corrections listed yet
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Click &ldquo;Check Spelling &amp; Grammar&rdquo; above to scan
                  for Malayalam/English spelling, punctuation, spacing, and
                  formatting fixes without rewriting your sentences.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {corrections.map((c) => (
                  <div
                    key={c.id}
                    className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-medium text-slate-700 dark:text-slate-300">
                        {CATEGORY_LABELS[c.category] || c.category}
                      </span>
                      <span
                        className={`font-medium ${
                          c.status === 'accepted'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : c.status === 'rejected'
                              ? 'text-slate-400 dark:text-slate-500'
                              : c.isUncertain
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-indigo-600 dark:text-indigo-400'
                        }`}
                      >
                        {c.isUncertain && c.status === 'pending'
                          ? 'Flagged for review'
                          : c.status.charAt(0).toUpperCase() + c.status.slice(1)}
                      </span>
                    </div>

                    {c.isUncertain ? (
                      <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <div>
                          <p className="malayalam-prose font-semibold">
                            &ldquo;{c.originalSnippet}&rdquo;
                          </p>
                          <p className="mt-0.5">{c.reason}</p>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-2.5 space-y-1.5 text-sm">
                        <div className="malayalam-prose rounded-md bg-rose-50/70 px-2.5 py-1 text-rose-800 line-through dark:bg-rose-950/30 dark:text-rose-300">
                          {c.originalSnippet}
                        </div>
                        <div className="malayalam-prose rounded-md bg-emerald-50/80 px-2.5 py-1 font-medium text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
                          {c.suggestedSnippet}
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {c.reason}
                        </p>
                      </div>
                    )}

                    <div className="mt-3 flex items-center gap-2">
                      {!c.isUncertain && (
                        <button
                          type="button"
                          disabled={busyCorrectionId === c.id}
                          onClick={() => handleSingleDecision(c.id, 'accepted')}
                          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            c.status === 'accepted'
                              ? 'bg-emerald-600 text-white'
                              : 'border border-slate-200 text-slate-700 hover:bg-emerald-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-emerald-950/40'
                          }`}
                        >
                          <Check className="h-3.5 w-3.5" />
                          Accept
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busyCorrectionId === c.id}
                        onClick={() => handleSingleDecision(c.id, 'rejected')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          c.status === 'rejected'
                            ? 'bg-slate-700 text-white'
                            : 'border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
                        }`}
                      >
                        <X className="h-3.5 w-3.5" />
                        {c.isUncertain ? 'Dismiss Flag' : 'Reject'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 3: Final Script (Manual Editor + Save + Restore) */}
      {activeTab === 'final' && (
        <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Final Script Editor
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Edit Malayalam or English text directly. Your Original Transcript
                remains safely preserved.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(finalDraft)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5" />
                {copiedNotice ? 'Copied' : 'Copy Script'}
              </button>
              <button
                type="button"
                disabled={isSavingDraft}
                onClick={handleSaveManualDraft}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {isSavingDraft ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save Final Script
              </button>
            </div>
          </div>

          <textarea
            value={finalDraft}
            onChange={(e) => setFinalDraft(e.target.value)}
            rows={14}
            className="malayalam-prose mt-4 w-full rounded-lg border border-slate-200 bg-slate-50 p-4 text-[15px] text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:bg-slate-900"
          />
        </div>
      )}
    </div>
  );
};
