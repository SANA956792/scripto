import React, { useRef, useState } from 'react';
import { Download, FileText, Loader2 } from 'lucide-react';
import html2canvas from 'html2canvas-pro';
import { jsPDF } from 'jspdf';
import { recordExportLocal } from '../lib/scriptoDb';
import {
  ExportItem,
  PLATFORM_OPTIONS,
  ProjectSummary,
  SceneItem,
  TranscriptItem,
} from '../types/studio';

type ExportFormat = 'docx' | 'pdf' | 'txt';
type ExportScope =
  | 'original'
  | 'corrected'
  | 'formatted'
  | 'scene_wise'
  | 'complete';

interface ExportCenterPanelProps {
  projects: ProjectSummary[];
  activeProject: ProjectSummary | null;
  transcript: TranscriptItem | null;
  scenes: SceneItem[];
  exportHistory: ExportItem[];
  onSelectProject: (projectId: string) => void;
  onRefresh: () => Promise<void>;
}

const SCOPE_OPTIONS: Array<{
  value: ExportScope;
  label: string;
  description: string;
}> = [
  {
    value: 'original',
    label: 'Original Transcript',
    description: 'Verbatim speech transcript exactly as captured.',
  },
  {
    value: 'corrected',
    label: 'Corrected Text',
    description: 'Script with your accepted spelling and grammar edits.',
  },
  {
    value: 'formatted',
    label: 'Professionally Formatted Script',
    description:
      'Cleanly structured paragraphs, dialogue lines, and headings ready for production.',
  },
  {
    value: 'scene_wise',
    label: 'Scene-wise Script',
    description: 'Ordered scenes containing the original dialogue/narration.',
  },
  {
    value: 'complete',
    label: 'Complete Script with Scene Details',
    description:
      'Includes original, corrected, formatted script, and all scene production cues.',
  },
];

export const ExportCenterPanel: React.FC<ExportCenterPanelProps> = ({
  projects,
  activeProject,
  transcript,
  scenes,
  exportHistory,
  onSelectProject,
  onRefresh,
}) => {
  const [format, setFormat] = useState<ExportFormat>('docx');
  const [scope, setScope] = useState<ExportScope>('complete');
  const [isExporting, setIsExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pdfRenderRef = useRef<HTMLDivElement | null>(null);

  const platformLabel =
    PLATFORM_OPTIONS.find((p) => p.value === activeProject?.platformFormat)
      ?.label || 'Video Script';

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const renderUnicodePdf = async (filename: string) => {
    const container = pdfRenderRef.current;
    if (!container) {
      throw new Error('PDF preview surface is not ready.');
    }
    await document.fonts.ready;

    const canvas = await html2canvas(container, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
    });

    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
    });

    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const imgWidth = pageWidth;
    const imgHeight = (canvas.height * imgWidth) / canvas.width;

    let heightLeft = imgHeight;
    let position = 0;

    pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
    heightLeft -= pageHeight;

    while (heightLeft > 0) {
      position -= pageHeight;
      pdf.addPage();
      pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
      heightLeft -= pageHeight;
    }

    pdf.save(filename);
  };

  const handleExport = async () => {
    if (!activeProject) return;
    setIsExporting(true);
    setErrorMsg(null);

    try {
      const res = await fetch('/api/export/document', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format,
          scope,
          projectTitle: activeProject.title,
          platformFormat: activeProject.platformFormat,
          detectedLanguage:
            transcript?.detectedLanguage || activeProject.languageMode,
          originalText: transcript?.originalText || '',
          finalText: transcript?.finalText || '',
          formattedText: transcript?.formattedText || '',
          scriptFormatType: transcript?.scriptFormatType || 'narration',
          scenes,
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Export failed.');
      }

      let exportedFilename = `${activeProject.title}_${scope}.${format}`;

      if (format === 'pdf') {
        const data = await res.json();
        exportedFilename = data.filename || `${activeProject.title}.pdf`;
        await renderUnicodePdf(exportedFilename);
      } else {
        const blob = await res.blob();
        const headerFilename = res.headers.get('X-Export-Filename');
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename\*=UTF-8''([^;]+)/);
        exportedFilename = headerFilename
          ? decodeURIComponent(headerFilename)
          : match
            ? decodeURIComponent(match[1])
            : `${activeProject.title}_${scope}.${format}`;
        triggerBlobDownload(blob, exportedFilename);
      }

      await recordExportLocal({
        projectId: activeProject.id,
        format,
        exportScope: scope,
        filename: exportedFilename,
      });
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to export document.'
      );
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              Export Center
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Download production-ready DOCX, PDF, and TXT files with full
              Malayalam Unicode font rendering.
            </p>
          </div>

          <select
            value={activeProject?.id || ''}
            onChange={(e) => onSelectProject(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            {projects.length === 0 ? (
              <option value="">No scripts available</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))
            )}
          </select>
        </div>

        {!activeProject ? (
          <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">
            Select or create a script project to export files.
          </p>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="space-y-5 lg:col-span-5">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  File Format
                </label>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {(['docx', 'pdf', 'txt'] as ExportFormat[]).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setFormat(f)}
                      className={`rounded-lg border px-3 py-2.5 text-xs font-semibold uppercase transition-colors ${
                        format === f
                          ? 'border-indigo-600 bg-indigo-600 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300'
                      }`}
                    >
                      .{f}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Document Scope
                </label>
                <div className="mt-2 space-y-2">
                  {SCOPE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setScope(opt.value)}
                      className={`w-full rounded-lg border p-3 text-left transition-colors ${
                        scope === opt.value
                          ? 'border-indigo-600 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/40'
                          : 'border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {opt.label}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {opt.description}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {errorMsg && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
                  {errorMsg}
                </div>
              )}

              <button
                type="button"
                disabled={isExporting}
                onClick={handleExport}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50"
              >
                {isExporting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                {isExporting
                  ? `Generating ${format.toUpperCase()}...`
                  : `Download ${format.toUpperCase()}`}
              </button>
            </div>

            {/* Print-clean White Document Preview (also used for Malayalam Unicode PDF generation) */}
            <div className="lg:col-span-7">
              <div className="mb-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Document Print Preview (Noto Sans Malayalam)</span>
                <span>{platformLabel}</span>
              </div>
              <div className="max-h-[540px] overflow-y-auto rounded-xl border border-slate-200 bg-slate-100 p-4 dark:border-slate-800 dark:bg-slate-950">
                <div
                  ref={pdfRenderRef}
                  style={{
                    backgroundColor: '#ffffff',
                    color: '#0f172a',
                    padding: '36px',
                    fontFamily:
                      "'Noto Sans Malayalam', 'Manrope', system-ui, sans-serif",
                  }}
                  className="mx-auto max-w-[680px] rounded-md shadow-sm"
                >
                  <h1 className="text-xl font-bold text-slate-900">
                    {activeProject.title}
                  </h1>
                  <p className="mt-1 text-xs text-slate-500">
                    {platformLabel} · Language:{' '}
                    {transcript?.detectedLanguage || activeProject.languageMode}
                  </p>

                  {(scope === 'original' || scope === 'complete') && (
                    <div className="mt-6">
                      <h2 className="border-b border-slate-200 pb-1 text-sm font-semibold text-slate-800">
                        Original Transcript
                      </h2>
                      <p className="malayalam-prose mt-2 whitespace-pre-wrap text-[13px] text-slate-700">
                        {transcript?.originalText || 'No transcript recorded yet.'}
                      </p>
                    </div>
                  )}

                  {(scope === 'corrected' || scope === 'complete') && (
                    <div className="mt-6">
                      <h2 className="border-b border-slate-200 pb-1 text-sm font-semibold text-slate-800">
                        Corrected Text
                      </h2>
                      <p className="malayalam-prose mt-2 whitespace-pre-wrap text-[13px] text-slate-700">
                        {transcript?.finalText ||
                          transcript?.originalText ||
                          'No script available yet.'}
                      </p>
                    </div>
                  )}

                  {(scope === 'formatted' || scope === 'complete') && (
                    <div className="mt-6">
                      <h2 className="border-b border-slate-200 pb-1 text-sm font-semibold text-slate-800">
                        Professionally Formatted Script
                      </h2>
                      <div className="malayalam-prose mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-slate-800">
                        {transcript?.formattedText ||
                          transcript?.finalText ||
                          transcript?.originalText ||
                          'No formatted script available yet.'}
                      </div>
                    </div>
                  )}

                  {(scope === 'scene_wise' || scope === 'complete') && (
                    <div className="mt-6">
                      <h2 className="border-b border-slate-200 pb-1 text-sm font-semibold text-slate-800">
                        Scene Breakdown
                      </h2>
                      {scenes.length === 0 ? (
                        <p className="mt-2 text-xs text-slate-500">
                          No scenes organized yet.
                        </p>
                      ) : (
                        <div className="mt-3 space-y-4">
                          {scenes.map((scene) => {
                            const meta = [scene.location, scene.timeOfDay]
                              .filter(Boolean)
                              .join(' · ');
                            return (
                              <div
                                key={scene.id}
                                className="border-b border-slate-100 pb-3"
                              >
                                <div className="text-xs font-bold text-indigo-700">
                                  SCENE {scene.sceneNumber}: {scene.title} (~
                                  {scene.durationEstimateSeconds}s)
                                  {meta ? ` — ${meta}` : ''}
                                </div>
                                <p className="malayalam-prose mt-1.5 whitespace-pre-wrap text-[13px] text-slate-800">
                                  {scene.originalDialogue}
                                </p>
                                {scope === 'complete' && (
                                  <div className="mt-2 space-y-0.5 text-[11px] text-slate-600">
                                    {scene.voiceOver && (
                                      <div>
                                        <strong>Voice-Over:</strong> {scene.voiceOver}
                                      </div>
                                    )}
                                    {scene.visualSuggestion && (
                                      <div>
                                        <strong>Visual:</strong>{' '}
                                        {scene.visualSuggestion}
                                      </div>
                                    )}
                                    {scene.onScreenText && (
                                      <div>
                                        <strong>On-Screen Text:</strong>{' '}
                                        {scene.onScreenText}
                                      </div>
                                    )}
                                    {scene.sceneDescription && (
                                      <div>
                                        <strong>Description:</strong>{' '}
                                        {scene.sceneDescription}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Export History */}
      {exportHistory.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Export History
          </h3>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <th className="py-2 pr-4 font-medium">File</th>
                  <th className="py-2 pr-4 font-medium">Format</th>
                  <th className="py-2 pr-4 font-medium">Scope</th>
                  <th className="py-2 text-right font-medium">Exported</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {exportHistory.map((ex) => (
                  <tr key={ex.id}>
                    <td className="flex items-center gap-2 py-2.5 pr-4 font-medium text-slate-800 dark:text-slate-200">
                      <FileText className="h-3.5 w-3.5 text-slate-400" />
                      {ex.filename}
                    </td>
                    <td className="py-2.5 pr-4 uppercase text-slate-600 dark:text-slate-300">
                      {ex.format}
                    </td>
                    <td className="py-2.5 pr-4 text-slate-600 dark:text-slate-300">
                      {ex.exportScope.replace('_', ' ')}
                    </td>
                    <td className="font-mono-tabular py-2.5 text-right text-slate-500 dark:text-slate-400">
                      {new Date(ex.createdAt).toLocaleString('en-IN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
