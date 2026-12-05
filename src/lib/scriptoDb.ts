import {
  CorrectionItem,
  ExportItem,
  LanguageMode,
  PlatformFormat,
  Profile,
  ProjectSummary,
  ProjectWorkspaceData,
  RecordingItem,
  ScriptFormatType,
  ScriptReminderItem,
  ScriptReviewStatus,
  TranscriptItem,
  TranscriptSegment,
  WorkReminderItem,
  WorkTaskItem,
  SceneItem,
} from '../types/studio';
import { applyAcceptedCorrections } from '../utils/correctionApplier';
import {
  countWords,
  normalizeFormattedScriptSpacing,
  organizeIntoCleanParagraphs,
} from '../utils/scriptFormatter';

const DB_NAME = 'scripto_studio_db';
const DB_VERSION = 1;
const LOCAL_USER_ID = 'local-browser-studio';

export interface DashboardPayload {
  profile: Profile;
  stats: {
    totalScripts: number;
    totalRecordings: number;
    totalExports: number;
  };
  recentScripts: ProjectSummary[];
  processingHistory: RecordingItem[];
}

interface StoredMetaEntry {
  key: string;
  value: unknown;
}

interface StoredRecordingBlob {
  recordingId: string;
  blob: Blob;
  mimeType: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openScriptoDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(
      new Error('IndexedDB is unavailable in this browser environment.')
    );
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;

      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('projects')) {
        const store = db.createObjectStore('projects', { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('recordings')) {
        const store = db.createObjectStore('recordings', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('recordingBlobs')) {
        db.createObjectStore('recordingBlobs', { keyPath: 'recordingId' });
      }
      if (!db.objectStoreNames.contains('transcripts')) {
        const store = db.createObjectStore('transcripts', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('corrections')) {
        const store = db.createObjectStore('corrections', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
        store.createIndex('transcriptId', 'transcriptId', { unique: false });
      }
      if (!db.objectStoreNames.contains('scenes')) {
        const store = db.createObjectStore('scenes', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('exports')) {
        const store = db.createObjectStore('exports', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('workTasks')) {
        const store = db.createObjectStore('workTasks', { keyPath: 'id' });
        store.createIndex('dueAt', 'dueAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('workReminders')) {
        const store = db.createObjectStore('workReminders', { keyPath: 'id' });
        store.createIndex('workTaskId', 'workTaskId', { unique: false });
        store.createIndex('scheduledFor', 'scheduledFor', { unique: false });
      }
      if (!db.objectStoreNames.contains('scriptReminders')) {
        const store = db.createObjectStore('scriptReminders', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
        store.createIndex('scheduledFor', 'scheduledFor', { unique: false });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Failed to open local Scripto database.'));
    };
  });

  return dbPromise;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB operation failed.'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

async function getAllFromStore<T>(storeName: string): Promise<T[]> {
  const db = await openScriptoDb();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const res = await idbRequest(store.getAll());
  await txDone(tx);
  return (res || []) as T[];
}

async function getByKey<T>(
  storeName: string,
  key: IDBValidKey
): Promise<T | undefined> {
  const db = await openScriptoDb();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const res = await idbRequest(store.get(key));
  await txDone(tx);
  return res as T | undefined;
}

async function getAllByIndex<T>(
  storeName: string,
  indexName: string,
  value: IDBValidKey
): Promise<T[]> {
  const db = await openScriptoDb();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const idx = store.index(indexName);
  const res = await idbRequest(idx.getAll(value));
  await txDone(tx);
  return (res || []) as T[];
}

async function putRecord<T>(storeName: string, record: T): Promise<void> {
  const db = await openScriptoDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(record);
  await txDone(tx);
}

async function deleteRecord(storeName: string, key: IDBValidKey): Promise<void> {
  const db = await openScriptoDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function detectTextLanguage(
  text: string
): 'malayalam' | 'english' | 'mixed' {
  const hasMalayalam = /[\u0D00-\u0D7F]/.test(text);
  const hasLatin = /[A-Za-z]/.test(text);
  if (hasMalayalam && hasLatin) return 'mixed';
  if (hasMalayalam) return 'malayalam';
  return 'english';
}

export function buildParagraphSegments(text: string): TranscriptSegment[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return (paragraphs.length > 0 ? paragraphs : [trimmed]).map((para, idx) => ({
    index: idx + 1,
    language: detectTextLanguage(para),
    text: para,
  }));
}

export function getTodayKolkataDateStr(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function isValidDateStr(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidTimeStr(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) {
    return false;
  }
  const [hh, mm] = value.split(':').map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

export function kolkataDateTimeToUtc(dateStr: string, timeStr: string): Date {
  const parsed = new Date(`${dateStr}T${timeStr}:00+05:30`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Invalid date or time format.');
  }
  return parsed;
}

function subtractDaysFromDateStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export async function getLocalProfile(): Promise<Profile> {
  const existing = await getByKey<StoredMetaEntry>('meta', 'profile');
  if (existing && existing.value && typeof existing.value === 'object') {
    return existing.value as Profile;
  }
  const now = new Date().toISOString();
  const defaultProfile: Profile = {
    id: LOCAL_USER_ID,
    uid: LOCAL_USER_ID,
    email: '',
    displayName: 'Creator',
    photoUrl: '',
    preferredLanguage: 'auto',
    themePreference: 'light',
    createdAt: now,
    updatedAt: now,
  };
  await putRecord<StoredMetaEntry>('meta', {
    key: 'profile',
    value: defaultProfile,
  });
  return defaultProfile;
}

export async function updateLocalProfile(patch: {
  displayName?: string;
  preferredLanguage?: LanguageMode;
  themePreference?: 'light' | 'dark';
}): Promise<Profile> {
  const current = await getLocalProfile();
  const next: Profile = {
    ...current,
    displayName:
      typeof patch.displayName === 'string' && patch.displayName.trim()
        ? patch.displayName.trim().slice(0, 80)
        : current.displayName,
    preferredLanguage: patch.preferredLanguage ?? current.preferredLanguage,
    themePreference: patch.themePreference ?? current.themePreference,
    updatedAt: new Date().toISOString(),
  };
  await putRecord<StoredMetaEntry>('meta', {
    key: 'profile',
    value: next,
  });
  return next;
}

function enrichProjects(
  rawProjects: ProjectSummary[],
  allTranscripts: TranscriptItem[],
  allScenes: SceneItem[],
  allRecordings: RecordingItem[]
): ProjectSummary[] {
  const sorted = [...rawProjects].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
  return sorted.map((proj) => {
    const projTranscripts = allTranscripts
      .filter((t) => t.projectId === proj.id)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    const latestTranscript = projTranscripts[0];
    const sceneCount = allScenes.filter((s) => s.projectId === proj.id).length;
    const recordingCount = allRecordings.filter(
      (r) => r.projectId === proj.id
    ).length;

    return {
      ...proj,
      wordCount: latestTranscript?.wordCount ?? 0,
      detectedLanguage:
        latestTranscript?.detectedLanguage ?? proj.languageMode,
      sceneCount,
      recordingCount,
    };
  });
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const [rawProjects, allTranscripts, allScenes, allRecordings] =
    await Promise.all([
      getAllFromStore<ProjectSummary>('projects'),
      getAllFromStore<TranscriptItem>('transcripts'),
      getAllFromStore<SceneItem>('scenes'),
      getAllFromStore<RecordingItem>('recordings'),
    ]);
  return enrichProjects(rawProjects, allTranscripts, allScenes, allRecordings);
}

export async function getDashboardPayload(): Promise<DashboardPayload> {
  const [
    profile,
    rawProjects,
    allRecordings,
    allTranscripts,
    allScenes,
    allExports,
  ] = await Promise.all([
    getLocalProfile(),
    getAllFromStore<ProjectSummary>('projects'),
    getAllFromStore<RecordingItem>('recordings'),
    getAllFromStore<TranscriptItem>('transcripts'),
    getAllFromStore<SceneItem>('scenes'),
    getAllFromStore<ExportItem>('exports'),
  ]);

  const enriched = enrichProjects(
    rawProjects,
    allTranscripts,
    allScenes,
    allRecordings
  );
  const sortedRecordings = [...allRecordings].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  return {
    profile,
    stats: {
      totalScripts: rawProjects.length,
      totalRecordings: allRecordings.length,
      totalExports: allExports.length,
    },
    recentScripts: enriched.slice(0, 6),
    processingHistory: sortedRecordings.slice(0, 8),
  };
}

export async function createProject(input: {
  title: string;
  description?: string;
  languageMode?: LanguageMode;
  platformFormat?: PlatformFormat;
}): Promise<ProjectSummary> {
  const now = new Date().toISOString();
  const project: ProjectSummary = {
    id: newId(),
    userId: LOCAL_USER_ID,
    title: input.title.trim().slice(0, 140) || 'Untitled Script',
    description: (input.description || '').trim(),
    languageMode: input.languageMode || 'auto',
    platformFormat: input.platformFormat || 'youtube_video',
    status: 'PENDING',
    selectedDate: null,
    reminderScheduledAt: null,
    reminderStatus: 'none',
    createdAt: now,
    updatedAt: now,
    wordCount: 0,
    detectedLanguage: input.languageMode || 'auto',
    sceneCount: 0,
    recordingCount: 0,
  };
  await putRecord('projects', project);
  return project;
}

export async function updateProject(
  projectId: string,
  patch: Partial<{
    title: string;
    description: string;
    languageMode: LanguageMode;
    platformFormat: PlatformFormat;
  }>
): Promise<ProjectSummary> {
  const existing = await getByKey<ProjectSummary>('projects', projectId);
  if (!existing) {
    throw new Error('Script project not found.');
  }
  const updated: ProjectSummary = {
    ...existing,
    title:
      typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 140)
        : existing.title,
    description:
      typeof patch.description === 'string'
        ? patch.description.trim()
        : existing.description,
    languageMode: patch.languageMode ?? existing.languageMode,
    platformFormat: patch.platformFormat ?? existing.platformFormat,
    updatedAt: new Date().toISOString(),
  };
  await putRecord('projects', updated);
  return updated;
}

export async function getProjectWorkspace(
  projectId: string
): Promise<ProjectWorkspaceData> {
  const project = await getByKey<ProjectSummary>('projects', projectId);
  if (!project) {
    throw new Error('Script project not found.');
  }

  const [projRecordings, projTranscripts, projCorrections, projScenes, projExports] =
    await Promise.all([
      getAllByIndex<RecordingItem>('recordings', 'projectId', projectId),
      getAllByIndex<TranscriptItem>('transcripts', 'projectId', projectId),
      getAllByIndex<CorrectionItem>('corrections', 'projectId', projectId),
      getAllByIndex<SceneItem>('scenes', 'projectId', projectId),
      getAllByIndex<ExportItem>('exports', 'projectId', projectId),
    ]);

  projRecordings.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  projTranscripts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  const latestTranscript = projTranscripts[0] || null;
  const activeCorrections = latestTranscript
    ? projCorrections
        .filter((c) => c.transcriptId === latestTranscript.id)
        .sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  projScenes.sort((a, b) => a.sceneNumber - b.sceneNumber);
  projExports.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  return {
    project: {
      ...project,
      wordCount: latestTranscript?.wordCount ?? 0,
      detectedLanguage:
        latestTranscript?.detectedLanguage ?? project.languageMode,
      sceneCount: projScenes.length,
      recordingCount: projRecordings.length,
    },
    recordings: projRecordings,
    transcript: latestTranscript,
    corrections: activeCorrections,
    scenes: projScenes,
    exports: projExports,
  };
}

export async function deleteProject(projectId: string): Promise<void> {
  const [
    projRecordings,
    projTranscripts,
    projCorrections,
    projScenes,
    projExports,
    projReminders,
  ] = await Promise.all([
    getAllByIndex<RecordingItem>('recordings', 'projectId', projectId),
    getAllByIndex<TranscriptItem>('transcripts', 'projectId', projectId),
    getAllByIndex<CorrectionItem>('corrections', 'projectId', projectId),
    getAllByIndex<SceneItem>('scenes', 'projectId', projectId),
    getAllByIndex<ExportItem>('exports', 'projectId', projectId),
    getAllByIndex<ScriptReminderItem>('scriptReminders', 'projectId', projectId),
  ]);

  const db = await openScriptoDb();
  const tx = db.transaction(
    [
      'projects',
      'recordings',
      'recordingBlobs',
      'transcripts',
      'corrections',
      'scenes',
      'exports',
      'scriptReminders',
    ],
    'readwrite'
  );

  tx.objectStore('projects').delete(projectId);
  for (const r of projRecordings) {
    tx.objectStore('recordings').delete(r.id);
    tx.objectStore('recordingBlobs').delete(r.id);
  }
  for (const t of projTranscripts) tx.objectStore('transcripts').delete(t.id);
  for (const c of projCorrections) tx.objectStore('corrections').delete(c.id);
  for (const s of projScenes) tx.objectStore('scenes').delete(s.id);
  for (const ex of projExports) tx.objectStore('exports').delete(ex.id);
  for (const rem of projReminders) tx.objectStore('scriptReminders').delete(rem.id);

  await txDone(tx);
}

export async function updateProjectReview(
  projectId: string,
  status: ScriptReviewStatus,
  selectedDate?: string | null
): Promise<ProjectSummary> {
  const existing = await getByKey<ProjectSummary>('projects', projectId);
  if (!existing) {
    throw new Error('Script project not found.');
  }

  const existingReminders = await getAllByIndex<ScriptReminderItem>(
    'scriptReminders',
    'projectId',
    projectId
  );
  const nowIso = new Date().toISOString();

  // Cancel any previous pending script reminders
  for (const rem of existingReminders) {
    if (rem.status === 'pending' || rem.status === 'processing') {
      await putRecord('scriptReminders', {
        ...rem,
        status: 'cancelled',
        updatedAt: nowIso,
      });
    }
  }

  let nextSelectedDate: string | null = existing.selectedDate ?? null;
  let nextReminderAt: string | null = null;
  let nextReminderStatus = 'none';

  if (status === 'PENDING' || status === 'REJECTED') {
    nextSelectedDate = null;
    nextReminderAt = null;
    nextReminderStatus = 'none';
  } else if (status === 'ACCEPTED') {
    if (selectedDate) {
      if (!isValidDateStr(selectedDate)) {
        throw new Error('Invalid Completion / Submission Date.');
      }
      const todayIst = getTodayKolkataDateStr();
      if (selectedDate <= todayIst) {
        throw new Error('Please select a future Completion / Submission Date.');
      }
      nextSelectedDate = selectedDate;
      const reminderDateStr = subtractDaysFromDateStr(selectedDate, 1);
      const scheduledUtc = kolkataDateTimeToUtc(reminderDateStr, '09:00');
      nextReminderAt = scheduledUtc.toISOString();
      const isPast = scheduledUtc.getTime() <= Date.now();
      nextReminderStatus = isPast ? 'past_skipped' : 'pending';

      const newReminder: ScriptReminderItem = {
        id: newId(),
        userId: LOCAL_USER_ID,
        projectId,
        selectedDate,
        dedupeKey: `script:${projectId}:${selectedDate}`,
        title: `Submission Tomorrow: ${existing.title}`,
        body: `Your accepted script "${existing.title}" has a completion/submission date of ${selectedDate}.`,
        targetUrl: `/?section=scripts`,
        scheduledFor: nextReminderAt,
        status: isPast ? 'past_skipped' : 'pending',
        attempts: 0,
        sentAt: null,
        errorMessage: '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await putRecord('scriptReminders', newReminder);
    }
  }

  const updated: ProjectSummary = {
    ...existing,
    status,
    selectedDate: nextSelectedDate,
    reminderScheduledAt: nextReminderAt,
    reminderStatus: nextReminderStatus,
    updatedAt: nowIso,
  };
  await putRecord('projects', updated);
  return updated;
}

export async function saveManualScript(input: {
  projectId?: string | null;
  title?: string;
  languageMode?: LanguageMode;
  platformFormat?: PlatformFormat;
  text: string;
  formattedText?: string;
  scriptFormatType?: ScriptFormatType;
}): Promise<{ projectId: string; transcript: TranscriptItem }> {
  const nowIso = new Date().toISOString();
  let projId = input.projectId || null;
  let proj: ProjectSummary | undefined = projId
    ? await getByKey<ProjectSummary>('projects', projId)
    : undefined;

  if (!proj) {
    const cleanTitle =
      input.title?.trim() ||
      `Script ${new Date().toLocaleDateString('en-IN')}`;
    proj = await createProject({
      title: cleanTitle,
      languageMode: input.languageMode || 'auto',
      platformFormat: input.platformFormat || 'youtube_video',
    });
    projId = proj.id;
  } else if (input.title || input.languageMode || input.platformFormat) {
    proj = await updateProject(proj.id, {
      title: input.title,
      languageMode: input.languageMode,
      platformFormat: input.platformFormat,
    });
  }

  const existingTranscripts = await getAllByIndex<TranscriptItem>(
    'transcripts',
    'projectId',
    projId!
  );
  existingTranscripts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  const existing = existingTranscripts[0];

  const finalBody = input.text ?? '';
  const formattedBody =
    input.formattedText !== undefined
      ? input.formattedText
      : finalBody
        ? organizeIntoCleanParagraphs(finalBody)
        : '';
  const basisForMeta = formattedBody || finalBody;
  const wordCount = countWords(basisForMeta);
  const detectedLanguage = basisForMeta.trim()
    ? detectTextLanguage(basisForMeta)
    : proj.languageMode;
  const segmentsJson = buildParagraphSegments(basisForMeta);

  if (existing) {
    const updated: TranscriptItem = {
      ...existing,
      // Keep originalText immutable once captured
      originalText: existing.originalText || finalBody,
      finalText: finalBody,
      formattedText: formattedBody,
      scriptFormatType: input.scriptFormatType ?? existing.scriptFormatType,
      detectedLanguage,
      wordCount,
      segmentsJson,
      updatedAt: nowIso,
    };
    await putRecord('transcripts', updated);
    await putRecord('projects', { ...proj, updatedAt: nowIso });
    return { projectId: projId!, transcript: updated };
  }

  const created: TranscriptItem = {
    id: newId(),
    userId: LOCAL_USER_ID,
    projectId: projId!,
    recordingId: null,
    originalText: finalBody,
    finalText: finalBody,
    formattedText: formattedBody,
    scriptFormatType: input.scriptFormatType || 'narration',
    detectedLanguage,
    wordCount,
    segmentsJson,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await putRecord('transcripts', created);
  await putRecord('projects', { ...proj, updatedAt: nowIso });
  return { projectId: projId!, transcript: created };
}

export async function ensureProjectAndTranscriptForLive(input: {
  projectId?: string | null;
  title?: string;
  languageMode?: LanguageMode;
  platformFormat?: PlatformFormat;
}): Promise<{ project: ProjectSummary; transcript: TranscriptItem; corrections: CorrectionItem[] }> {
  let proj: ProjectSummary | undefined = input.projectId
    ? await getByKey<ProjectSummary>('projects', input.projectId)
    : undefined;

  if (!proj) {
    proj = await createProject({
      title:
        input.title?.trim() ||
        `Live Dictation ${new Date().toLocaleDateString('en-IN')}`,
      languageMode: input.languageMode || 'auto',
      platformFormat: input.platformFormat || 'youtube_video',
    });
  }

  const existingTranscripts = await getAllByIndex<TranscriptItem>(
    'transcripts',
    'projectId',
    proj.id
  );
  existingTranscripts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  let transcript = existingTranscripts[0];
  if (!transcript) {
    const nowIso = new Date().toISOString();
    transcript = {
      id: newId(),
      userId: LOCAL_USER_ID,
      projectId: proj.id,
      recordingId: null,
      originalText: '',
      finalText: '',
      formattedText: '',
      scriptFormatType: 'narration',
      detectedLanguage: proj.languageMode || 'mixed',
      wordCount: 0,
      segmentsJson: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await putRecord('transcripts', transcript);
  }

  const allCorrections = await getAllByIndex<CorrectionItem>(
    'corrections',
    'transcriptId',
    transcript.id
  );
  allCorrections.sort((a, b) => a.orderIndex - b.orderIndex);

  return { project: proj, transcript, corrections: allCorrections };
}

export async function updateTranscript(
  transcriptId: string,
  patch: Partial<{
    originalText: string;
    finalText: string;
    formattedText: string;
    scriptFormatType: ScriptFormatType;
    detectedLanguage: string;
    wordCount: number;
    segmentsJson: TranscriptSegment[];
  }>
): Promise<TranscriptItem> {
  const existing = await getByKey<TranscriptItem>('transcripts', transcriptId);
  if (!existing) {
    throw new Error('Transcript not found.');
  }
  const nowIso = new Date().toISOString();
  const nextFinal = patch.finalText ?? existing.finalText;
  const nextFormatted = patch.formattedText ?? existing.formattedText;
  const basis = nextFormatted || nextFinal || existing.originalText;
  const updated: TranscriptItem = {
    ...existing,
    originalText: patch.originalText ?? existing.originalText,
    finalText: nextFinal,
    formattedText: nextFormatted,
    scriptFormatType: patch.scriptFormatType ?? existing.scriptFormatType,
    detectedLanguage:
      patch.detectedLanguage ??
      (basis.trim() ? detectTextLanguage(basis) : existing.detectedLanguage),
    wordCount: patch.wordCount ?? countWords(basis),
    segmentsJson: patch.segmentsJson ?? existing.segmentsJson,
    updatedAt: nowIso,
  };
  await putRecord('transcripts', updated);

  const proj = await getByKey<ProjectSummary>('projects', existing.projectId);
  if (proj) {
    await putRecord('projects', { ...proj, updatedAt: nowIso });
  }
  return updated;
}

export async function replaceCorrectionsForTranscript(
  projectId: string,
  transcriptId: string,
  incoming: Array<{
    category: CorrectionItem['category'];
    originalSnippet: string;
    suggestedSnippet: string;
    reason: string;
    isUncertain: boolean;
  }>,
  options: { appendOnly?: boolean } = {}
): Promise<CorrectionItem[]> {
  const existing = await getAllByIndex<CorrectionItem>(
    'corrections',
    'transcriptId',
    transcriptId
  );
  existing.sort((a, b) => a.orderIndex - b.orderIndex);

  const nowIso = new Date().toISOString();

  if (!options.appendOnly) {
    const db = await openScriptoDb();
    const tx = db.transaction('corrections', 'readwrite');
    const store = tx.objectStore('corrections');
    for (const old of existing) {
      store.delete(old.id);
    }
    const created: CorrectionItem[] = incoming.map((item, idx) => ({
      id: newId(),
      userId: LOCAL_USER_ID,
      projectId,
      transcriptId,
      orderIndex: idx,
      category: item.category,
      originalSnippet: item.originalSnippet,
      suggestedSnippet: item.suggestedSnippet,
      reason: item.reason,
      isUncertain: item.isUncertain,
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    }));
    for (const c of created) {
      store.put(c);
    }
    await txDone(tx);
    return created;
  }

  const seen = new Set(
    existing.map((c) => `${c.originalSnippet}:::${c.suggestedSnippet}`)
  );
  let nextIdx =
    existing.length > 0 ? existing[existing.length - 1].orderIndex + 1 : 0;
  const added: CorrectionItem[] = [];
  for (const item of incoming) {
    const key = `${item.originalSnippet}:::${item.suggestedSnippet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const created: CorrectionItem = {
      id: newId(),
      userId: LOCAL_USER_ID,
      projectId,
      transcriptId,
      orderIndex: nextIdx++,
      category: item.category,
      originalSnippet: item.originalSnippet,
      suggestedSnippet: item.suggestedSnippet,
      reason: item.reason,
      isUncertain: item.isUncertain,
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    added.push(created);
    await putRecord('corrections', created);
  }
  return [...existing, ...added];
}

export async function decideCorrection(
  correctionId: string,
  status: 'accepted' | 'rejected' | 'pending'
): Promise<{
  corrections: CorrectionItem[];
  transcript: TranscriptItem | null;
}> {
  const target = await getByKey<CorrectionItem>('corrections', correctionId);
  if (!target) {
    throw new Error('Correction item not found.');
  }
  const nowIso = new Date().toISOString();
  await putRecord('corrections', {
    ...target,
    status,
    updatedAt: nowIso,
  });

  const allForTranscript = await getAllByIndex<CorrectionItem>(
    'corrections',
    'transcriptId',
    target.transcriptId
  );
  allForTranscript.sort((a, b) => a.orderIndex - b.orderIndex);

  const transcript = await getByKey<TranscriptItem>(
    'transcripts',
    target.transcriptId
  );
  if (!transcript) {
    return { corrections: allForTranscript, transcript: null };
  }

  const reconstructed = applyAcceptedCorrections(
    transcript.originalText || transcript.finalText,
    allForTranscript
  );
  const updatedTranscript = await updateTranscript(transcript.id, {
    finalText: reconstructed,
    wordCount: countWords(reconstructed || transcript.formattedText),
    detectedLanguage: detectTextLanguage(reconstructed || transcript.formattedText),
  });

  return { corrections: allForTranscript, transcript: updatedTranscript };
}

export async function bulkCorrectionsAction(
  projectId: string,
  action: 'accept_all' | 'reject_all' | 'restore_original'
): Promise<{
  corrections: CorrectionItem[];
  transcript: TranscriptItem | null;
}> {
  const projTranscripts = await getAllByIndex<TranscriptItem>(
    'transcripts',
    'projectId',
    projectId
  );
  projTranscripts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  const transcript = projTranscripts[0];
  if (!transcript) {
    throw new Error('No transcript found for this script.');
  }

  const allCorr = await getAllByIndex<CorrectionItem>(
    'corrections',
    'transcriptId',
    transcript.id
  );
  allCorr.sort((a, b) => a.orderIndex - b.orderIndex);

  const nowIso = new Date().toISOString();
  const nextCorr = allCorr.map((c) => {
    if (action === 'accept_all') {
      return c.isUncertain
        ? c
        : { ...c, status: 'accepted' as const, updatedAt: nowIso };
    }
    if (action === 'reject_all') {
      return { ...c, status: 'rejected' as const, updatedAt: nowIso };
    }
    return { ...c, status: 'pending' as const, updatedAt: nowIso };
  });

  const db = await openScriptoDb();
  const tx = db.transaction('corrections', 'readwrite');
  const store = tx.objectStore('corrections');
  for (const c of nextCorr) {
    store.put(c);
  }
  await txDone(tx);

  let nextFinal = transcript.originalText;
  let nextFormatted = transcript.formattedText;

  if (action === 'accept_all') {
    nextFinal = applyAcceptedCorrections(
      transcript.originalText || transcript.finalText,
      nextCorr
    );
    nextFormatted = organizeIntoCleanParagraphs(nextFinal);
  } else if (action === 'reject_all') {
    nextFinal = transcript.originalText || transcript.finalText;
    nextFormatted = organizeIntoCleanParagraphs(nextFinal);
  } else {
    nextFinal = transcript.originalText;
    nextFormatted = organizeIntoCleanParagraphs(transcript.originalText);
  }

  const updatedTranscript = await updateTranscript(transcript.id, {
    finalText: nextFinal,
    formattedText: nextFormatted,
    scriptFormatType:
      action === 'restore_original' ? 'narration' : transcript.scriptFormatType,
    wordCount: countWords(nextFormatted || nextFinal),
    detectedLanguage: detectTextLanguage(nextFormatted || nextFinal),
  });

  return { corrections: nextCorr, transcript: updatedTranscript };
}

export async function saveRecordingLocal(input: {
  blob: Blob;
  title: string;
  sourceType: 'microphone' | 'upload';
  mimeType: string;
  durationSeconds: number;
  originalFilename: string;
  languageMode: LanguageMode;
  platformFormat: PlatformFormat;
  projectId?: string | null;
}): Promise<{ recording: RecordingItem; projectId: string }> {
  let projId = input.projectId || null;
  let proj: ProjectSummary | undefined = projId
    ? await getByKey<ProjectSummary>('projects', projId)
    : undefined;

  if (!proj) {
    proj = await createProject({
      title: input.title.trim() || 'Voice Recording',
      languageMode: input.languageMode,
      platformFormat: input.platformFormat,
    });
    projId = proj.id;
  }

  const nowIso = new Date().toISOString();
  const recordingId = newId();
  const recording: RecordingItem = {
    id: recordingId,
    userId: LOCAL_USER_ID,
    projectId: projId!,
    title: input.title.trim() || input.originalFilename || 'Audio Recording',
    sourceType: input.sourceType,
    mimeType: input.mimeType || input.blob.type || 'audio/webm',
    fileSizeBytes: input.blob.size,
    durationSeconds: Math.max(0, Math.round(input.durationSeconds || 0)),
    storageKey: `idb://${recordingId}`,
    originalFilename: input.originalFilename || 'recording.webm',
    uploadStatus: 'uploaded',
    transcriptionStatus: 'pending',
    status: 'uploaded',
    errorMessage: '',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const db = await openScriptoDb();
  const tx = db.transaction(
    ['recordings', 'recordingBlobs', 'projects'],
    'readwrite'
  );
  tx.objectStore('recordings').put(recording);
  tx.objectStore('recordingBlobs').put({
    recordingId,
    blob: input.blob,
    mimeType: recording.mimeType,
  } satisfies StoredRecordingBlob);
  tx.objectStore('projects').put({ ...proj, updatedAt: nowIso });
  await txDone(tx);

  return { recording, projectId: projId! };
}

export async function getRecordingWithBlob(
  recordingId: string
): Promise<{ recording: RecordingItem; blob: Blob | null } | null> {
  const recording = await getByKey<RecordingItem>('recordings', recordingId);
  if (!recording) return null;
  const blobEntry = await getByKey<StoredRecordingBlob>(
    'recordingBlobs',
    recordingId
  );
  return { recording, blob: blobEntry?.blob || null };
}

export async function updateRecordingStatus(
  recordingId: string,
  patch: Partial<RecordingItem>
): Promise<RecordingItem> {
  const existing = await getByKey<RecordingItem>('recordings', recordingId);
  if (!existing) {
    throw new Error('Recording not found.');
  }
  const updated: RecordingItem = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await putRecord('recordings', updated);
  return updated;
}

export async function saveTranscriptionResultForRecording(input: {
  recordingId: string;
  mergeMode: 'append' | 'replace';
  transcription: {
    originalText: string;
    detectedLanguage: 'malayalam' | 'english' | 'mixed';
    segments: TranscriptSegment[];
    wordCount: number;
  };
}): Promise<{ recording: RecordingItem; transcript: TranscriptItem; projectId: string }> {
  const recording = await getByKey<RecordingItem>('recordings', input.recordingId);
  if (!recording) {
    throw new Error('Recording not found.');
  }

  const proj = await getByKey<ProjectSummary>('projects', recording.projectId);
  if (!proj) {
    throw new Error('Parent script project not found.');
  }

  const existingTranscripts = await getAllByIndex<TranscriptItem>(
    'transcripts',
    'projectId',
    proj.id
  );
  existingTranscripts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  const existing = existingTranscripts[0];
  const nowIso = new Date().toISOString();

  let transcript: TranscriptItem;
  if (existing && input.mergeMode === 'append') {
    const mergedOrig = existing.originalText.trim()
      ? `${existing.originalText.trim()}\n\n${input.transcription.originalText.trim()}`
      : input.transcription.originalText.trim();
    const mergedFinal = existing.finalText.trim()
      ? `${existing.finalText.trim()}\n\n${input.transcription.originalText.trim()}`
      : input.transcription.originalText.trim();
    const mergedFormatted = existing.formattedText.trim()
      ? `${existing.formattedText.trim()}\n\n${organizeIntoCleanParagraphs(input.transcription.originalText)}`
      : organizeIntoCleanParagraphs(input.transcription.originalText);

    transcript = await updateTranscript(existing.id, {
      originalText: mergedOrig,
      finalText: mergedFinal,
      formattedText: mergedFormatted,
      detectedLanguage: detectTextLanguage(mergedOrig),
      wordCount: countWords(mergedOrig),
      segmentsJson: buildParagraphSegments(mergedOrig),
    });
  } else if (existing) {
    const cleanOrig = input.transcription.originalText.trim();
    const cleanFormatted = organizeIntoCleanParagraphs(cleanOrig);
    transcript = {
      ...existing,
      recordingId: recording.id,
      originalText: cleanOrig,
      finalText: cleanOrig,
      formattedText: cleanFormatted,
      scriptFormatType: 'narration',
      detectedLanguage: input.transcription.detectedLanguage,
      wordCount: input.transcription.wordCount,
      segmentsJson: input.transcription.segments,
      updatedAt: nowIso,
    };
    await putRecord('transcripts', transcript);
  } else {
    const cleanOrig = input.transcription.originalText.trim();
    const cleanFormatted = organizeIntoCleanParagraphs(cleanOrig);
    transcript = {
      id: newId(),
      userId: LOCAL_USER_ID,
      projectId: proj.id,
      recordingId: recording.id,
      originalText: cleanOrig,
      finalText: cleanOrig,
      formattedText: cleanFormatted,
      scriptFormatType: 'narration',
      detectedLanguage: input.transcription.detectedLanguage,
      wordCount: input.transcription.wordCount,
      segmentsJson: input.transcription.segments,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await putRecord('transcripts', transcript);
  }

  const updatedRec = await updateRecordingStatus(recording.id, {
    status: 'transcribed',
    transcriptionStatus: 'completed',
    errorMessage: '',
  });

  await putRecord('projects', { ...proj, updatedAt: nowIso });

  return {
    recording: updatedRec,
    transcript,
    projectId: proj.id,
  };
}

export async function deleteRecordingLocal(recordingId: string): Promise<void> {
  const db = await openScriptoDb();
  const tx = db.transaction(['recordings', 'recordingBlobs'], 'readwrite');
  tx.objectStore('recordings').delete(recordingId);
  tx.objectStore('recordingBlobs').delete(recordingId);
  await txDone(tx);
}

// Scene Manager operations
export async function replaceScenesForProject(
  projectId: string,
  generatedScenes: Array<
    Omit<
      SceneItem,
      'id' | 'userId' | 'projectId' | 'createdAt' | 'updatedAt'
    >
  >
): Promise<SceneItem[]> {
  const existing = await getAllByIndex<SceneItem>('scenes', 'projectId', projectId);
  const nowIso = new Date().toISOString();
  const db = await openScriptoDb();
  const tx = db.transaction(['scenes', 'projects'], 'readwrite');
  const store = tx.objectStore('scenes');
  for (const old of existing) {
    store.delete(old.id);
  }
  const created: SceneItem[] = generatedScenes.map((s, idx) => ({
    id: newId(),
    userId: LOCAL_USER_ID,
    projectId,
    sceneNumber: idx + 1,
    title: s.title || `Scene ${idx + 1}`,
    location: s.location || '',
    timeOfDay: s.timeOfDay || '',
    originalDialogue: s.originalDialogue || '',
    voiceOver: s.voiceOver || '',
    visualSuggestion: s.visualSuggestion || '',
    onScreenText: s.onScreenText || '',
    sceneDescription: s.sceneDescription || '',
    platformNotes: s.platformNotes || '',
    durationEstimateSeconds: s.durationEstimateSeconds || 15,
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
  for (const item of created) {
    store.put(item);
  }
  await txDone(tx);

  const proj = await getByKey<ProjectSummary>('projects', projectId);
  if (proj) {
    await putRecord('projects', { ...proj, updatedAt: nowIso });
  }
  return created;
}

export async function addSceneLocal(
  projectId: string,
  input: {
    title?: string;
    originalDialogue?: string;
    durationEstimateSeconds?: number;
  }
): Promise<SceneItem> {
  const existing = await getAllByIndex<SceneItem>('scenes', 'projectId', projectId);
  const nowIso = new Date().toISOString();
  const scene: SceneItem = {
    id: newId(),
    userId: LOCAL_USER_ID,
    projectId,
    sceneNumber: existing.length + 1,
    title: input.title?.trim() || `Scene ${existing.length + 1}`,
    location: '',
    timeOfDay: '',
    originalDialogue: input.originalDialogue || '',
    voiceOver: '',
    visualSuggestion: '',
    onScreenText: '',
    sceneDescription: '',
    platformNotes: '',
    durationEstimateSeconds: input.durationEstimateSeconds || 15,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await putRecord('scenes', scene);
  return scene;
}

export async function updateSceneLocal(
  sceneId: string,
  patch: Partial<SceneItem>
): Promise<SceneItem> {
  const existing = await getByKey<SceneItem>('scenes', sceneId);
  if (!existing) throw new Error('Scene not found.');
  const updated: SceneItem = {
    ...existing,
    title: patch.title ?? existing.title,
    location: patch.location ?? existing.location,
    timeOfDay: patch.timeOfDay ?? existing.timeOfDay,
    originalDialogue: patch.originalDialogue ?? existing.originalDialogue,
    voiceOver: patch.voiceOver ?? existing.voiceOver,
    visualSuggestion: patch.visualSuggestion ?? existing.visualSuggestion,
    onScreenText: patch.onScreenText ?? existing.onScreenText,
    sceneDescription: patch.sceneDescription ?? existing.sceneDescription,
    platformNotes: patch.platformNotes ?? existing.platformNotes,
    durationEstimateSeconds:
      patch.durationEstimateSeconds ?? existing.durationEstimateSeconds,
    updatedAt: new Date().toISOString(),
  };
  await putRecord('scenes', updated);
  return updated;
}

export async function deleteSceneLocal(sceneId: string): Promise<void> {
  const target = await getByKey<SceneItem>('scenes', sceneId);
  if (!target) return;
  await deleteRecord('scenes', sceneId);

  const remaining = await getAllByIndex<SceneItem>(
    'scenes',
    'projectId',
    target.projectId
  );
  remaining.sort((a, b) => a.sceneNumber - b.sceneNumber);
  const nowIso = new Date().toISOString();
  const db = await openScriptoDb();
  const tx = db.transaction('scenes', 'readwrite');
  const store = tx.objectStore('scenes');
  remaining.forEach((s, idx) => {
    store.put({ ...s, sceneNumber: idx + 1, updatedAt: nowIso });
  });
  await txDone(tx);
}

export async function reorderScenesLocal(
  projectId: string,
  orderedIds: string[]
): Promise<void> {
  const existing = await getAllByIndex<SceneItem>('scenes', 'projectId', projectId);
  const byId = new Map(existing.map((s) => [s.id, s]));
  const nowIso = new Date().toISOString();
  const reordered: SceneItem[] = [];
  for (const id of orderedIds) {
    const s = byId.get(id);
    if (s) {
      reordered.push(s);
      byId.delete(id);
    }
  }
  for (const leftover of byId.values()) {
    reordered.push(leftover);
  }
  const db = await openScriptoDb();
  const tx = db.transaction('scenes', 'readwrite');
  const store = tx.objectStore('scenes');
  reordered.forEach((s, idx) => {
    store.put({ ...s, sceneNumber: idx + 1, updatedAt: nowIso });
  });
  await txDone(tx);
}

export async function mergeScenesLocal(
  projectId: string,
  primarySceneId: string,
  secondarySceneId: string
): Promise<void> {
  const existing = await getAllByIndex<SceneItem>('scenes', 'projectId', projectId);
  existing.sort((a, b) => a.sceneNumber - b.sceneNumber);
  const primary = existing.find((s) => s.id === primarySceneId);
  const secondary = existing.find((s) => s.id === secondarySceneId);
  if (!primary || !secondary) {
    throw new Error('Scenes not found for merge.');
  }

  const nowIso = new Date().toISOString();
  const merged: SceneItem = {
    ...primary,
    originalDialogue: [primary.originalDialogue, secondary.originalDialogue]
      .filter((x) => x && x.trim())
      .join('\n\n'),
    voiceOver: [primary.voiceOver, secondary.voiceOver]
      .filter((x) => x && x.trim())
      .join(' | '),
    visualSuggestion: [primary.visualSuggestion, secondary.visualSuggestion]
      .filter((x) => x && x.trim())
      .join(' | '),
    onScreenText: [primary.onScreenText, secondary.onScreenText]
      .filter((x) => x && x.trim())
      .join(' · '),
    sceneDescription: [primary.sceneDescription, secondary.sceneDescription]
      .filter((x) => x && x.trim())
      .join(' '),
    durationEstimateSeconds:
      (primary.durationEstimateSeconds || 0) +
      (secondary.durationEstimateSeconds || 0),
    updatedAt: nowIso,
  };

  const remaining = existing
    .filter((s) => s.id !== secondarySceneId)
    .map((s) => (s.id === primarySceneId ? merged : s));

  const db = await openScriptoDb();
  const tx = db.transaction('scenes', 'readwrite');
  const store = tx.objectStore('scenes');
  store.delete(secondarySceneId);
  remaining.forEach((s, idx) => {
    store.put({ ...s, sceneNumber: idx + 1, updatedAt: nowIso });
  });
  await txDone(tx);
}

export async function splitSceneLocal(sceneId: string): Promise<void> {
  const target = await getByKey<SceneItem>('scenes', sceneId);
  if (!target) throw new Error('Scene not found.');
  const all = await getAllByIndex<SceneItem>(
    'scenes',
    'projectId',
    target.projectId
  );
  all.sort((a, b) => a.sceneNumber - b.sceneNumber);

  const text = (target.originalDialogue || '').trim();
  const paras = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  let firstPart = '';
  let secondPart = '';
  if (paras.length >= 2) {
    const mid = Math.ceil(paras.length / 2);
    firstPart = paras.slice(0, mid).join('\n\n');
    secondPart = paras.slice(mid).join('\n\n');
  } else {
    const sentences = text
      .split(/(?<=[.?!\u0964])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length >= 2) {
      const mid = Math.ceil(sentences.length / 2);
      firstPart = sentences.slice(0, mid).join(' ');
      secondPart = sentences.slice(mid).join(' ');
    } else {
      const words = text.split(/\s+/).filter(Boolean);
      const mid = Math.ceil(words.length / 2);
      firstPart = words.slice(0, mid).join(' ');
      secondPart = words.slice(mid).join(' ');
    }
  }

  const nowIso = new Date().toISOString();
  const halfDuration = Math.max(
    5,
    Math.round((target.durationEstimateSeconds || 15) / 2)
  );
  const firstScene: SceneItem = {
    ...target,
    originalDialogue: firstPart,
    durationEstimateSeconds: halfDuration,
    updatedAt: nowIso,
  };
  const secondScene: SceneItem = {
    ...target,
    id: newId(),
    title: `${target.title} (Part 2)`,
    originalDialogue: secondPart,
    durationEstimateSeconds: Math.max(
      5,
      (target.durationEstimateSeconds || 15) - halfDuration
    ),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const nextList: SceneItem[] = [];
  for (const item of all) {
    if (item.id === target.id) {
      nextList.push(firstScene, secondScene);
    } else {
      nextList.push(item);
    }
  }

  const db = await openScriptoDb();
  const tx = db.transaction('scenes', 'readwrite');
  const store = tx.objectStore('scenes');
  nextList.forEach((s, idx) => {
    store.put({ ...s, sceneNumber: idx + 1, updatedAt: nowIso });
  });
  await txDone(tx);
}

export async function recordExportLocal(input: {
  projectId: string;
  format: 'docx' | 'pdf' | 'txt';
  exportScope: ExportItem['exportScope'];
  filename: string;
}): Promise<ExportItem> {
  const entry: ExportItem = {
    id: newId(),
    userId: LOCAL_USER_ID,
    projectId: input.projectId,
    format: input.format,
    exportScope: input.exportScope,
    filename: input.filename,
    createdAt: new Date().toISOString(),
  };
  await putRecord('exports', entry);
  return entry;
}

// My Work Tasks & Reminders
function normalizeOffsets(offsets: unknown): number[] {
  const allowed = new Set([0, 5, 15, 30, 60]);
  if (!Array.isArray(offsets)) return [0];
  const unique = Array.from(
    new Set(offsets.filter((o): o is number => typeof o === 'number' && allowed.has(o)))
  );
  unique.sort((a, b) => a - b);
  return unique.length > 0 ? unique : [0];
}

function buildWorkRemindersForTask(task: WorkTaskItem): WorkReminderItem[] {
  const dueMs = new Date(task.dueAt).getTime();
  const nowMs = Date.now();
  const nowIso = new Date().toISOString();

  return task.reminderOffsets.map((offsetMinutes) => {
    const scheduledMs = dueMs - offsetMinutes * 60 * 1000;
    const scheduledIso = new Date(scheduledMs).toISOString();
    const isPast = scheduledMs <= nowMs;
    const label =
      offsetMinutes === 0 ? 'due now' : `in ${offsetMinutes} min`;
    return {
      id: newId(),
      userId: LOCAL_USER_ID,
      workTaskId: task.id,
      dedupeKey: `work:${task.id}:${task.dueAt}:${offsetMinutes}`,
      offsetMinutes,
      title:
        offsetMinutes === 0
          ? `Work Due: ${task.title}`
          : `Upcoming Work (${label}): ${task.title}`,
      body: task.description
        ? `${task.description} — Scheduled ${task.dueDate} at ${task.dueTime} IST`
        : `Scheduled for ${task.dueDate} at ${task.dueTime} IST`,
      targetUrl: '/?section=scripts&tab=work',
      scheduledFor: scheduledIso,
      status: task.status === 'completed' ? 'cancelled' : isPast ? 'past_skipped' : 'pending',
      attempts: 0,
      sentAt: null,
      errorMessage: '',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  });
}

export async function listWork(): Promise<{
  tasks: WorkTaskItem[];
  notifications: WorkReminderItem[];
}> {
  const [tasks, notifications] = await Promise.all([
    getAllFromStore<WorkTaskItem>('workTasks'),
    getAllFromStore<WorkReminderItem>('workReminders'),
  ]);
  tasks.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
  notifications.sort(
    (a, b) =>
      new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime()
  );
  return { tasks, notifications };
}

export async function createWorkTaskLocal(input: {
  title: string;
  description?: string;
  dueDate: string;
  dueTime: string;
  reminderOffsets?: number[];
}): Promise<WorkTaskItem> {
  if (!input.title.trim()) {
    throw new Error('Work title is required.');
  }
  if (!isValidDateStr(input.dueDate) || !isValidTimeStr(input.dueTime)) {
    throw new Error('Please provide a valid due date and due time.');
  }
  const dueAt = kolkataDateTimeToUtc(input.dueDate, input.dueTime).toISOString();
  const nowIso = new Date().toISOString();
  const task: WorkTaskItem = {
    id: newId(),
    userId: LOCAL_USER_ID,
    title: input.title.trim().slice(0, 140),
    description: (input.description || '').trim(),
    dueDate: input.dueDate,
    dueTime: input.dueTime,
    dueAt,
    reminderOffsets: normalizeOffsets(input.reminderOffsets),
    status: 'pending',
    completedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const reminders = buildWorkRemindersForTask(task);
  const db = await openScriptoDb();
  const tx = db.transaction(['workTasks', 'workReminders'], 'readwrite');
  tx.objectStore('workTasks').put(task);
  const remStore = tx.objectStore('workReminders');
  for (const r of reminders) {
    remStore.put(r);
  }
  await txDone(tx);
  return task;
}

export async function updateWorkTaskLocal(
  taskId: string,
  patch: Partial<{
    title: string;
    description: string;
    dueDate: string;
    dueTime: string;
    reminderOffsets: number[];
    status: 'pending' | 'completed';
  }>
): Promise<WorkTaskItem> {
  const existing = await getByKey<WorkTaskItem>('workTasks', taskId);
  if (!existing) {
    throw new Error('Work task not found.');
  }

  const nextDueDate = patch.dueDate ?? existing.dueDate;
  const nextDueTime = patch.dueTime ?? existing.dueTime;
  if (!isValidDateStr(nextDueDate) || !isValidTimeStr(nextDueTime)) {
    throw new Error('Please provide a valid due date and due time.');
  }

  const nowIso = new Date().toISOString();
  const nextStatus = patch.status ?? existing.status;
  const updated: WorkTaskItem = {
    ...existing,
    title:
      typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 140)
        : existing.title,
    description:
      typeof patch.description === 'string'
        ? patch.description.trim()
        : existing.description,
    dueDate: nextDueDate,
    dueTime: nextDueTime,
    dueAt: kolkataDateTimeToUtc(nextDueDate, nextDueTime).toISOString(),
    reminderOffsets:
      patch.reminderOffsets !== undefined
        ? normalizeOffsets(patch.reminderOffsets)
        : existing.reminderOffsets,
    status: nextStatus,
    completedAt:
      nextStatus === 'completed'
        ? existing.completedAt || nowIso
        : null,
    updatedAt: nowIso,
  };

  const oldReminders = await getAllByIndex<WorkReminderItem>(
    'workReminders',
    'workTaskId',
    taskId
  );
  const newReminders = buildWorkRemindersForTask(updated);

  const db = await openScriptoDb();
  const tx = db.transaction(['workTasks', 'workReminders'], 'readwrite');
  tx.objectStore('workTasks').put(updated);
  const remStore = tx.objectStore('workReminders');
  for (const old of oldReminders) {
    remStore.delete(old.id);
  }
  for (const r of newReminders) {
    remStore.put(r);
  }
  await txDone(tx);
  return updated;
}

export async function deleteWorkTaskLocal(taskId: string): Promise<void> {
  const oldReminders = await getAllByIndex<WorkReminderItem>(
    'workReminders',
    'workTaskId',
    taskId
  );
  const db = await openScriptoDb();
  const tx = db.transaction(['workTasks', 'workReminders'], 'readwrite');
  tx.objectStore('workTasks').delete(taskId);
  const remStore = tx.objectStore('workReminders');
  for (const old of oldReminders) {
    remStore.delete(old.id);
  }
  await txDone(tx);
}

export async function claimDueLocalReminders(): Promise<
  Array<{
    store: 'workReminders' | 'scriptReminders';
    item: WorkReminderItem | ScriptReminderItem;
  }>
> {
  const nowMs = Date.now();
  const [workRems, scriptRems] = await Promise.all([
    getAllFromStore<WorkReminderItem>('workReminders'),
    getAllFromStore<ScriptReminderItem>('scriptReminders'),
  ]);

  const due: Array<{
    store: 'workReminders' | 'scriptReminders';
    item: WorkReminderItem | ScriptReminderItem;
  }> = [];

  for (const r of workRems) {
    if (r.status === 'pending') {
      const schedMs = new Date(r.scheduledFor).getTime();
      if (!Number.isNaN(schedMs) && schedMs <= nowMs) {
        due.push({ store: 'workReminders', item: r });
      }
    }
  }
  for (const r of scriptRems) {
    if (r.status === 'pending') {
      const schedMs = new Date(r.scheduledFor).getTime();
      if (!Number.isNaN(schedMs) && schedMs <= nowMs) {
        due.push({ store: 'scriptReminders', item: r });
      }
    }
  }

  return due;
}

export async function markLocalReminderSent(
  store: 'workReminders' | 'scriptReminders',
  item: WorkReminderItem | ScriptReminderItem
): Promise<void> {
  const nowIso = new Date().toISOString();
  await putRecord(store, {
    ...item,
    status: 'sent',
    sentAt: nowIso,
    attempts: (item.attempts || 0) + 1,
    updatedAt: nowIso,
  });
}

export interface LocalBrandingRecord {
  logoUrl: string;
  isCustom: boolean;
  mimeType: string;
  originalFilename: string;
  width: number | null;
  height: number | null;
  updatedAt: string;
}

const CUSTOM_BRANDING_META_KEY = 'studio_custom_branding';

export async function getCustomBrandingLocal(): Promise<LocalBrandingRecord | null> {
  try {
    const entry = await getByKey<StoredMetaEntry>(
      'meta',
      CUSTOM_BRANDING_META_KEY
    );
    const val = entry?.value as Partial<LocalBrandingRecord> | undefined;
    if (
      val &&
      typeof val.logoUrl === 'string' &&
      val.logoUrl.length > 0 &&
      typeof val.mimeType === 'string'
    ) {
      return {
        logoUrl: val.logoUrl,
        isCustom: Boolean(val.isCustom),
        mimeType: val.mimeType,
        originalFilename:
          typeof val.originalFilename === 'string'
            ? val.originalFilename
            : 'Studio Logo',
        width: typeof val.width === 'number' ? val.width : null,
        height: typeof val.height === 'number' ? val.height : null,
        updatedAt:
          typeof val.updatedAt === 'string' ? val.updatedAt : 'custom',
      };
    }
  } catch {
    // Ignore IndexedDB read errors
  }
  return null;
}

export async function saveCustomBrandingLocal(
  record: LocalBrandingRecord
): Promise<void> {
  await putRecord<StoredMetaEntry>('meta', {
    key: CUSTOM_BRANDING_META_KEY,
    value: record,
  });
}

export async function clearCustomBrandingLocal(): Promise<void> {
  await deleteRecord('meta', CUSTOM_BRANDING_META_KEY);
}

export { normalizeFormattedScriptSpacing };
