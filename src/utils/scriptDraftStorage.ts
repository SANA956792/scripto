export interface LocalScriptDraft {
  projectId: string | null;
  transcriptId: string | null;
  title: string;
  languageMode: string;
  platformFormat: string;
  finalText: string;
  formattedText: string;
  dirty: boolean;
  updatedAt: number;
}

const DRAFT_PREFIX = 'vs_script_draft_v1';

export function buildScriptDraftKey(
  scope: 'studio' | 'manual',
  userId: string | undefined,
  projectId: string | null | undefined
): string {
  const safeUser = (userId || 'anon').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeProj = projectId ? projectId.trim() : 'new';
  return `${DRAFT_PREFIX}:${scope}:${safeUser}:${safeProj}`;
}

export function readLocalScriptDraft(key: string): LocalScriptDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalScriptDraft> | null;
    if (!parsed || typeof parsed.updatedAt !== 'number') return null;
    return {
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null,
      transcriptId:
        typeof parsed.transcriptId === 'string' ? parsed.transcriptId : null,
      title: typeof parsed.title === 'string' ? parsed.title : '',
      languageMode:
        typeof parsed.languageMode === 'string' ? parsed.languageMode : 'auto',
      platformFormat:
        typeof parsed.platformFormat === 'string'
          ? parsed.platformFormat
          : 'youtube_video',
      finalText: typeof parsed.finalText === 'string' ? parsed.finalText : '',
      formattedText:
        typeof parsed.formattedText === 'string' ? parsed.formattedText : '',
      dirty: Boolean(parsed.dirty),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function writeLocalScriptDraft(
  key: string,
  draft: LocalScriptDraft
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

export function removeLocalScriptDraft(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}
