export type LanguageMode = 'auto' | 'ml' | 'en' | 'mixed';

export type PlatformFormat =
  | 'instagram_reels'
  | 'youtube_video'
  | 'youtube_shorts'
  | 'facebook_video'
  | 'educational_video'
  | 'promotional_video';

export interface Profile {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  preferredLanguage: LanguageMode;
  themePreference: 'light' | 'dark';
  createdAt: string;
  updatedAt: string;
}

export type ScriptReviewStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED';

export interface ProjectSummary {
  id: string;
  userId: string;
  title: string;
  description: string;
  languageMode: LanguageMode;
  platformFormat: PlatformFormat;
  status: ScriptReviewStatus | string;
  selectedDate?: string | null;
  reminderScheduledAt?: string | null;
  reminderStatus?: string;
  createdAt: string;
  updatedAt: string;
  wordCount?: number;
  detectedLanguage?: string;
  sceneCount?: number;
  recordingCount?: number;
}

export interface RecordingItem {
  id: string;
  userId: string;
  projectId: string;
  title: string;
  sourceType: 'microphone' | 'upload';
  mimeType: string;
  fileSizeBytes: number;
  durationSeconds: number;
  storageKey: string;
  originalFilename: string;
  uploadStatus?: 'uploaded' | 'error' | string;
  transcriptionStatus?: 'pending' | 'transcribing' | 'completed' | 'error' | string;
  status: 'uploaded' | 'transcribing' | 'transcribed' | 'error';
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface TranscriptSegment {
  index: number;
  startTime?: string;
  endTime?: string;
  language?: string;
  text: string;
}

export type ScriptFormatType =
  | 'narration'
  | 'dialogue'
  | 'video_script'
  | 'educational'
  | 'promotional';

export interface TranscriptItem {
  id: string;
  userId: string;
  projectId: string;
  recordingId: string | null;
  originalText: string;
  finalText: string;
  formattedText: string;
  scriptFormatType: ScriptFormatType;
  detectedLanguage: string;
  wordCount: number;
  segmentsJson: TranscriptSegment[];
  createdAt: string;
  updatedAt: string;
}

export interface CorrectionItem {
  id: string;
  userId: string;
  projectId: string;
  transcriptId: string;
  orderIndex: number;
  category:
    | 'malayalam_spelling'
    | 'english_spelling'
    | 'grammar'
    | 'punctuation'
    | 'paragraph'
    | 'spacing'
    | 'alignment'
    | 'uncertain_malayalam';
  originalSnippet: string;
  suggestedSnippet: string;
  reason: string;
  isUncertain: boolean;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface SceneItem {
  id: string;
  userId: string;
  projectId: string;
  sceneNumber: number;
  title: string;
  location: string;
  timeOfDay: string;
  originalDialogue: string;
  voiceOver: string;
  visualSuggestion: string;
  onScreenText: string;
  sceneDescription: string;
  platformNotes: string;
  durationEstimateSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExportItem {
  id: string;
  userId: string;
  projectId: string;
  format: 'docx' | 'pdf' | 'txt';
  exportScope: 'original' | 'corrected' | 'formatted' | 'scene_wise' | 'complete';
  filename: string;
  createdAt: string;
}

export interface ProjectWorkspaceData {
  project: ProjectSummary;
  recordings: RecordingItem[];
  transcript: TranscriptItem | null;
  corrections: CorrectionItem[];
  scenes: SceneItem[];
  exports: ExportItem[];
}

export const PLATFORM_OPTIONS: Array<{
  value: PlatformFormat;
  label: string;
  aspect: string;
  guidance: string;
}> = [
  {
    value: 'youtube_video',
    label: 'YouTube Video',
    aspect: '16:9 Landscape',
    guidance: 'Structured intro, topic chapters, B-roll callouts, and end-screen CTA.',
  },
  {
    value: 'instagram_reels',
    label: 'Instagram Reels',
    aspect: '9:16 Vertical',
    guidance: 'Fast 2–3s opening hook, crisp visual cuts, and bold on-screen captions.',
  },
  {
    value: 'youtube_shorts',
    label: 'YouTube Shorts',
    aspect: '9:16 Vertical',
    guidance: 'Under 60s pacing with immediate visual hook and tight scene transitions.',
  },
  {
    value: 'facebook_video',
    label: 'Facebook Video',
    aspect: '16:9 / 4:5 Feed',
    guidance: 'Feed-stopping first frame with readable on-screen text for silent autoplay.',
  },
  {
    value: 'educational_video',
    label: 'Educational Video',
    aspect: '16:9 Lecture / Lesson',
    guidance: 'Step-by-step concept segmentation, slide cues, and clear visual aids.',
  },
  {
    value: 'promotional_video',
    label: 'Promotional Video',
    aspect: '16:9 / 9:16 Campaign',
    guidance: 'Problem-solution flow, product visual cues, and clear call-to-action.',
  },
];

export const LANGUAGE_OPTIONS: Array<{ value: LanguageMode; label: string }> = [
  { value: 'auto', label: 'Auto-Detect (Malayalam & English)' },
  { value: 'mixed', label: 'Mixed Malayalam + English' },
  { value: 'ml', label: 'Malayalam (മലയാളം)' },
  { value: 'en', label: 'English' },
];

export interface WorkTaskItem {
  id: string;
  userId: string;
  title: string;
  description: string;
  dueDate: string;
  dueTime: string;
  dueAt: string;
  reminderOffsets: number[];
  status: 'pending' | 'completed';
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ReminderDeliveryStatus =
  | 'pending'
  | 'processing'
  | 'sent'
  | 'cancelled'
  | 'failed'
  | 'past_skipped';

export interface ScriptReminderItem {
  id: string;
  userId: string;
  projectId: string;
  selectedDate: string;
  dedupeKey: string;
  title: string;
  body: string;
  targetUrl: string;
  scheduledFor: string;
  status: ReminderDeliveryStatus;
  attempts: number;
  sentAt: string | null;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkReminderItem {
  id: string;
  userId: string;
  workTaskId: string;
  dedupeKey: string;
  offsetMinutes: number;
  title: string;
  body: string;
  targetUrl: string;
  scheduledFor: string;
  status: ReminderDeliveryStatus;
  attempts: number;
  sentAt: string | null;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export const REMINDER_OFFSET_OPTIONS: Array<{
  minutes: number;
  label: string;
}> = [
  { minutes: 0, label: 'At scheduled time' },
  { minutes: 5, label: '5 minutes before' },
  { minutes: 15, label: '15 minutes before' },
  { minutes: 30, label: '30 minutes before' },
  { minutes: 60, label: '1 hour before' },
];
