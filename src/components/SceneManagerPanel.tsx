import React, { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Edit3,
  GitMerge,
  Loader2,
  Plus,
  Save,
  Scissors,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  addSceneLocal,
  deleteSceneLocal,
  getProjectWorkspace,
  mergeScenesLocal,
  reorderScenesLocal,
  replaceScenesForProject,
  splitSceneLocal,
  updateProject,
  updateSceneLocal,
} from '../lib/scriptoDb';
import {
  PLATFORM_OPTIONS,
  PlatformFormat,
  ProjectSummary,
  SceneItem,
} from '../types/studio';
import { parseJsonResponse } from '../utils/httpResponse';

interface SceneManagerPanelProps {
  project: ProjectSummary;
  hasTranscript: boolean;
  scenes: SceneItem[];
  onUpdated: () => Promise<void>;
}

export const SceneManagerPanel: React.FC<SceneManagerPanelProps> = ({
  project,
  hasTranscript,
  scenes,
  onUpdated,
}) => {
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformFormat>(
    project.platformFormat
  );
  const [isGenerating, setIsGenerating] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Partial<SceneItem>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const platformInfo = PLATFORM_OPTIONS.find(
    (p) => p.value === selectedPlatform
  );

  const handlePlatformChange = async (next: PlatformFormat) => {
    setSelectedPlatform(next);
    try {
      await updateProject(project.id, { platformFormat: next });
      await onUpdated();
    } catch {
      // Non-fatal
    }
  };

  const handleGenerateScenes = async () => {
    setIsGenerating(true);
    setErrorMsg(null);
    setConfirmRegenerate(false);
    try {
      const ws = await getProjectWorkspace(project.id);
      const text =
        ws.transcript?.formattedText ||
        ws.transcript?.finalText ||
        ws.transcript?.originalText ||
        '';
      if (!text.trim()) {
        throw new Error('Please write or transcribe script text before generating scenes.');
      }

      const res = await fetch('/api/ai/scenes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          platformFormat: selectedPlatform,
        }),
      });
      const data = await parseJsonResponse<{
        scenes?: Array<
          Omit<
            SceneItem,
            'id' | 'userId' | 'projectId' | 'createdAt' | 'updatedAt'
          >
        >;
      }>(res, 'Scene separation failed.');

      await replaceScenesForProject(project.id, data.scenes || []);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to separate scenes.'
      );
    } finally {
      setIsGenerating(false);
    }
  };

  const handleAddScene = async () => {
    setBusyId('add');
    setErrorMsg(null);
    try {
      const scene = await addSceneLocal(project.id, {
        title: `Scene ${scenes.length + 1}`,
        originalDialogue: '',
        durationEstimateSeconds: 15,
      });
      await onUpdated();
      setEditingId(scene.id);
      setEditDraft(scene);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to add scene.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (sceneId: string) => {
    setBusyId(sceneId);
    setErrorMsg(null);
    try {
      await updateSceneLocal(sceneId, editDraft);
      setEditingId(null);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to save scene changes.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteScene = async (sceneId: string) => {
    setBusyId(sceneId);
    setErrorMsg(null);
    try {
      await deleteSceneLocal(sceneId);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to delete scene.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= scenes.length) return;
    const reordered = [...scenes];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);

    setBusyId(moved.id);
    try {
      await reorderScenesLocal(
        project.id,
        reordered.map((s) => s.id)
      );
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to reorder scenes.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleMergeNext = async (index: number) => {
    if (index >= scenes.length - 1) return;
    const primary = scenes[index];
    const secondary = scenes[index + 1];
    setBusyId(primary.id);
    try {
      await mergeScenesLocal(project.id, primary.id, secondary.id);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to merge scenes.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleSplitScene = async (sceneId: string) => {
    setBusyId(sceneId);
    setErrorMsg(null);
    try {
      await splitSceneLocal(sceneId);
      await onUpdated();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to split scene.'
      );
    } finally {
      setBusyId(null);
    }
  };

  const totalSeconds = scenes.reduce(
    (sum, s) => sum + (s.durationEstimateSeconds || 0),
    0
  );

  return (
    <div className="space-y-5">
      {/* Platform Formatting & Generation Controls */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Scene Organization &amp; Platform Formatting
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Organizes your script into production scenes using natural pauses
              and topic shifts without rewriting your spoken words.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={selectedPlatform}
              onChange={(e) =>
                handlePlatformChange(e.target.value as PlatformFormat)
              }
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {PLATFORM_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.aspect})
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={!hasTranscript || isGenerating}
              onClick={() => {
                if (scenes.length > 0) setConfirmRegenerate(true);
                else handleGenerateScenes();
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {isGenerating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {scenes.length > 0 ? 'Re-separate Scenes' : 'Separate Into Scenes'}
            </button>

            <button
              type="button"
              disabled={busyId === 'add'}
              onClick={handleAddScene}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Scene
            </button>
          </div>
        </div>

        {platformInfo && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <span>
              Formatting profile: <strong className="text-slate-700 dark:text-slate-200">{platformInfo.label}</strong> · {platformInfo.guidance}
            </span>
            <span className="font-mono-tabular">
              {scenes.length} scenes · Est. {Math.floor(totalSeconds / 60)}m{' '}
              {totalSeconds % 60}s
            </span>
          </div>
        )}

        {confirmRegenerate && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100">
            <p className="font-medium">
              Replace existing scenes with a fresh AI breakdown?
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                onClick={handleGenerateScenes}
                className="rounded-md bg-amber-700 px-3 py-1 font-medium text-white hover:bg-amber-800"
              >
                Confirm Re-separate
              </button>
              <button
                type="button"
                onClick={() => setConfirmRegenerate(false)}
                className="rounded-md border border-amber-400 px-3 py-1 font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {scenes.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            No scenes created yet
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {hasTranscript
              ? 'Click "Separate Into Scenes" to segment your script automatically, or click "Add Scene" to build manually.'
              : 'Transcribe an audio recording first, or add scenes manually.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {scenes.map((scene, index) => {
            const isEditing = editingId === scene.id;
            return (
              <div
                key={scene.id}
                className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3 dark:border-slate-800">
                  <div className="flex items-center gap-3">
                    <span className="font-mono-tabular text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                      SCENE {scene.sceneNumber}
                    </span>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                      ·
                    </span>
                    {isEditing ? (
                      <input
                        type="text"
                        value={editDraft.title ?? ''}
                        onChange={(e) =>
                          setEditDraft({ ...editDraft, title: e.target.value })
                        }
                        className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-sm font-semibold text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    ) : (
                      <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {scene.title}
                      </h4>
                    )}
                    <span className="font-mono-tabular text-xs text-slate-400">
                      ~{scene.durationEstimateSeconds}s
                    </span>
                    {!isEditing && (scene.location || scene.timeOfDay) && (
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        · {[scene.location, scene.timeOfDay].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      disabled={index === 0 || busyId !== null}
                      onClick={() => handleMove(index, -1)}
                      title="Move up"
                      className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-slate-800"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={index === scenes.length - 1 || busyId !== null}
                      onClick={() => handleMove(index, 1)}
                      title="Move down"
                      className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-slate-800"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => handleSplitScene(scene.id)}
                      title="Split scene"
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <Scissors className="h-3.5 w-3.5" />
                      Split
                    </button>
                    {index < scenes.length - 1 && (
                      <button
                        type="button"
                        disabled={busyId !== null}
                        onClick={() => handleMergeNext(index)}
                        title="Merge with next scene"
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <GitMerge className="h-3.5 w-3.5" />
                        Merge Next
                      </button>
                    )}
                    {isEditing ? (
                      <button
                        type="button"
                        disabled={busyId === scene.id}
                        onClick={() => handleSaveEdit(scene.id)}
                        className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700"
                      >
                        <Save className="h-3.5 w-3.5" />
                        Save
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(scene.id);
                          setEditDraft(scene);
                        }}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        Edit
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => handleDeleteScene(scene.id)}
                      title="Delete scene"
                      className="rounded-md p-1.5 text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {isEditing ? (
                  <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div className="md:col-span-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Original Dialogue / Narration
                      </label>
                      <textarea
                        rows={3}
                        value={editDraft.originalDialogue ?? ''}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            originalDialogue: e.target.value,
                          })
                        }
                        className="malayalam-prose mt-1 w-full rounded-lg border border-slate-200 bg-white p-2.5 text-sm text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Voice-Over Cue
                      </label>
                      <input
                        type="text"
                        value={editDraft.voiceOver ?? ''}
                        onChange={(e) =>
                          setEditDraft({ ...editDraft, voiceOver: e.target.value })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Visual Suggestion
                      </label>
                      <input
                        type="text"
                        value={editDraft.visualSuggestion ?? ''}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            visualSuggestion: e.target.value,
                          })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        On-Screen Text
                      </label>
                      <input
                        type="text"
                        value={editDraft.onScreenText ?? ''}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            onScreenText: e.target.value,
                          })
                        }
                        className="malayalam-prose mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Duration (seconds)
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={editDraft.durationEstimateSeconds ?? 15}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            durationEstimateSeconds: Number(e.target.value) || 15,
                          })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Location (optional, if spoken)
                      </label>
                      <input
                        type="text"
                        value={editDraft.location ?? ''}
                        onChange={(e) =>
                          setEditDraft({ ...editDraft, location: e.target.value })
                        }
                        placeholder="Leave blank if not specified"
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Time of Day (optional, if spoken)
                      </label>
                      <input
                        type="text"
                        value={editDraft.timeOfDay ?? ''}
                        onChange={(e) =>
                          setEditDraft({ ...editDraft, timeOfDay: e.target.value })
                        }
                        placeholder="Leave blank if not specified"
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                    <div className="md:col-span-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Scene Description
                      </label>
                      <input
                        type="text"
                        value={editDraft.sceneDescription ?? ''}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            sceneDescription: e.target.value,
                          })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-12">
                    <div className="lg:col-span-6">
                      <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                        Original Dialogue / Narration
                      </p>
                      <p className="malayalam-prose mt-1.5 whitespace-pre-wrap text-sm text-slate-900 dark:text-slate-100">
                        {scene.originalDialogue || '—'}
                      </p>
                    </div>
                    <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:col-span-6">
                      <div>
                        <p className="font-medium text-slate-500 dark:text-slate-400">
                          Voice-Over
                        </p>
                        <p className="mt-0.5 text-slate-800 dark:text-slate-200">
                          {scene.voiceOver || '—'}
                        </p>
                      </div>
                      <div>
                        <p className="font-medium text-slate-500 dark:text-slate-400">
                          Visual Suggestion
                        </p>
                        <p className="mt-0.5 text-slate-800 dark:text-slate-200">
                          {scene.visualSuggestion || '—'}
                        </p>
                      </div>
                      <div>
                        <p className="font-medium text-slate-500 dark:text-slate-400">
                          On-Screen Text
                        </p>
                        <p className="malayalam-prose mt-0.5 text-slate-800 dark:text-slate-200">
                          {scene.onScreenText || '—'}
                        </p>
                      </div>
                      <div>
                        <p className="font-medium text-slate-500 dark:text-slate-400">
                          Scene Description
                        </p>
                        <p className="mt-0.5 text-slate-800 dark:text-slate-200">
                          {scene.sceneDescription || '—'}
                        </p>
                      </div>
                      {scene.platformNotes && (
                        <div className="sm:col-span-2 border-t border-slate-100 pt-2 dark:border-slate-800">
                          <p className="font-medium text-slate-500 dark:text-slate-400">
                            Platform Direction
                          </p>
                          <p className="mt-0.5 text-slate-700 dark:text-slate-300">
                            {scene.platformNotes}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
