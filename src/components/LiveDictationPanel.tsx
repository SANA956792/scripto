import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Check,
  CheckCheck,
  Copy,
  Download,
  FileText,
  Keyboard,
  Languages,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import {
  buildParagraphSegments,
  bulkCorrectionsAction,
  decideCorrection,
  detectTextLanguage,
  ensureProjectAndTranscriptForLive,
  getRecordingWithBlob,
  replaceCorrectionsForTranscript,
  saveManualScript,
  saveRecordingLocal,
  updateTranscript,
} from '../lib/scriptoDb';
import {
  CorrectionItem,
  LANGUAGE_OPTIONS,
  LanguageMode,
  PLATFORM_OPTIONS,
  PlatformFormat,
  RecordingItem,
  ScriptFormatType,
  TranscriptItem,
} from '../types/studio';
import {
  buildAudioDownloadFilename,
  countInt16Samples,
  encodeInt16ChunksToWavBlob,
  float32ToInt16,
  resolveAudioMimeType,
} from '../utils/audioWav';
import { HttpApiError, parseJsonResponse } from '../utils/httpResponse';
import {
  computeQuotaBackoffSeconds,
  countQueuedPcmSamples,
  estimatePcmSeconds,
  formatQuotaCooldownMessage,
  LIVE_AUDIO_SAMPLE_RATE,
  LIVE_MAX_AUTO_QUOTA_RETRIES,
  LIVE_MIN_REQUEST_INTERVAL_MS,
  shouldFlushLiveAudioBatch,
  takeCoalescedPcmBatch,
} from '../utils/liveTranscriptionQueue';
import {
  buildScriptDraftKey,
  readLocalScriptDraft,
  removeLocalScriptDraft,
  writeLocalScriptDraft,
} from '../utils/scriptDraftStorage';
import {
  fallbackManglishToMalayalam,
  hasLikelyManglish,
} from '../utils/manglishTransliterator';
import { appendLiveParagraphChunk, countWords } from '../utils/scriptFormatter';

interface LiveDictationPanelProps {
  projectId?: string | null;
  initialTitle?: string;
  initialLanguageMode?: LanguageMode;
  initialPlatformFormat?: PlatformFormat;
  defaultVoiceTypingEnabled?: boolean;
  transcript: TranscriptItem | null;
  corrections: CorrectionItem[];
  recordings?: RecordingItem[];
  onProjectCreated?: (projectId: string) => void;
  onRefresh: () => Promise<void>;
}

type DictationStatus =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'paused'
  | 'reconnecting'
  | 'error';

type DictationErrorCategory =
  | 'network'
  | 'microphone'
  | 'ai'
  | 'stream';

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const AUTO_SAVE_DEBOUNCE_MS = 400;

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

const FORMAT_TYPE_LABELS: Record<ScriptFormatType, string> = {
  narration: 'Paragraph Narration',
  dialogue: 'Dialogue Script',
  video_script: 'Video Production Script',
  educational: 'Educational Script',
  promotional: 'Promotional Script',
};

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function countEditorWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function countEditorParagraphs(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean).length;
}

function detectEditorLanguage(text: string, fallback: string): string {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  const hasMl = /[\u0D00-\u0D7F]/.test(trimmed);
  const hasEn = /[A-Za-z]/.test(trimmed);
  if (hasMl && hasEn) return 'Mixed Malayalam + English';
  if (hasMl) return 'Malayalam';
  if (hasEn) return 'English';
  return fallback;
}

/**
 * Downsamples Float32 audio from AudioContext sampleRate to 16kHz 16-bit PCM little-endian
 * and returns a base64 string suitable for Gemini Live audio/pcm;rate=16000.
 */
function encodeFloat32ToPcm16Base64(
  input: Float32Array,
  inputSampleRate: number
): string {
  const targetSampleRate = 16000;
  let samples: Float32Array;

  if (inputSampleRate === targetSampleRate) {
    samples = input;
  } else {
    const ratio = inputSampleRate / targetSampleRate;
    const newLength = Math.max(1, Math.round(input.length / ratio));
    samples = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[idx] ?? 0;
      const s1 = input[Math.min(idx + 1, input.length - 1)] ?? 0;
      samples[i] = s0 + (s1 - s0) * frac;
    }
  }

  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

interface DictationTransportConfig {
  runtime?: 'node' | 'vercel';
  wsSupported: boolean;
  wsUrl: string | null;
  httpChunkEndpoint: string;
  geminiConfigured: boolean;
}

function resampleFloat32To16kInt16(
  input: Float32Array,
  inputSampleRate: number
): Int16Array {
  const targetSampleRate = 16000;
  if (inputSampleRate === targetSampleRate) {
    return float32ToInt16(input);
  }
  const ratio = inputSampleRate / targetSampleRate;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? 0;
    const sample = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function computeAudioRms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / samples.length);
}

function appendSpokenTextLocal(existing: string, incoming: string): string {
  const cleanIncoming = incoming.trim();
  if (!cleanIncoming) return existing;
  if (!existing.trim()) return cleanIncoming;
  const endsWithSpaceOrNewline = /[\s\n]$/.test(existing);
  const startsWithPunctuation = /^[,.;:!?)]/.test(cleanIncoming);
  if (endsWithSpaceOrNewline || startsWithPunctuation) {
    return existing + cleanIncoming;
  }
  return `${existing} ${cleanIncoming}`;
}

export const LiveDictationPanel: React.FC<LiveDictationPanelProps> = ({
  projectId,
  initialTitle,
  initialLanguageMode = 'auto',
  initialPlatformFormat = 'youtube_video',
  defaultVoiceTypingEnabled = true,
  transcript,
  corrections: initialCorrections,
  recordings = [],
  onProjectCreated,
  onRefresh,
}) => {

  // Voice typing toggle + live status
  const [voiceTypingEnabled, setVoiceTypingEnabled] = useState<boolean>(
    defaultVoiceTypingEnabled
  );
  const [status, setStatus] = useState<DictationStatus>('idle');
  const [activeProjId, setActiveProjId] = useState<string | null>(
    projectId || null
  );
  const [activeTranscriptId, setActiveTranscriptId] = useState<string | null>(
    transcript?.id || null
  );
  const [originalText, setOriginalText] = useState(
    transcript?.originalText || ''
  );
  const [finalText, setFinalText] = useState(transcript?.finalText || '');
  const [formattedText, setFormattedText] = useState(
    transcript?.formattedText || transcript?.finalText || ''
  );
  const [scriptFormatType, setScriptFormatType] = useState<ScriptFormatType>(
    transcript?.scriptFormatType || 'narration'
  );
  const [interimText, setInterimText] = useState('');
  const [detectedLanguage, setDetectedLanguage] = useState(
    transcript?.detectedLanguage || initialLanguageMode
  );
  const [wordCount, setWordCount] = useState(transcript?.wordCount || 0);
  const [correctionsList, setCorrectionsList] =
    useState<CorrectionItem[]>(initialCorrections);

  const [languageMode, setLanguageMode] =
    useState<LanguageMode>(initialLanguageMode);
  const [platformFormat, setPlatformFormat] = useState<PlatformFormat>(
    initialPlatformFormat
  );
  const [titleDraft, setTitleDraft] = useState(initialTitle || '');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Script view & manual typing state
  const [textTab, setTextTab] = useState<'formatted' | 'corrected' | 'original'>(
    'formatted'
  );
  const [textAlign, setTextAlign] = useState<'left' | 'center' | 'right'>(() => {
    if (typeof window === 'undefined') return 'left';
    const saved = window.localStorage.getItem(
      `vs_align_${projectId || 'default'}`
    );
    return saved === 'center' || saved === 'right' ? saved : 'left';
  });
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(
    transcript?.formattedText || transcript?.finalText ? 'saved' : 'idle'
  );
  const [saveErrorDetail, setSaveErrorDetail] = useState<string | null>(null);
  const [formatSuccessMsg, setFormatSuccessMsg] = useState<string | null>(null);
  const [draftRecoveredMsg, setDraftRecoveredMsg] = useState<string | null>(
    null
  );
  const [isProofreading, setIsProofreading] = useState(false);
  const [isFormatting, setIsFormatting] = useState(false);
  const [busyCorrectionId, setBusyCorrectionId] = useState<string | null>(null);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [recordedVoiceBlob, setRecordedVoiceBlob] = useState<Blob | null>(null);
  const [isDownloadingVoice, setIsDownloadingVoice] = useState(false);
  const [downloadFallback, setDownloadFallback] = useState<{
    url: string;
    filename: string;
  } | null>(null);
  const [voiceDownloadError, setVoiceDownloadError] = useState<string | null>(
    null
  );
  const [quotaNotice, setQuotaNotice] = useState<string | null>(null);
  const [quotaCountdownSeconds, setQuotaCountdownSeconds] = useState<number>(0);
  const [pendingAudioSeconds, setPendingAudioSeconds] = useState<number>(0);
  const [quotaRetriesExhausted, setQuotaRetriesExhausted] = useState<boolean>(false);
  const [isFlushingPendingAudio, setIsFlushingPendingAudio] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCategory, setErrorCategory] =
    useState<DictationErrorCategory | null>(null);
  const [autoManglishEnabled, setAutoManglishEnabled] = useState(true);
  const [isTransliterating, setIsTransliterating] = useState(false);
  const [undoManglishSnapshot, setUndoManglishSnapshot] = useState<{
    tab: 'formatted' | 'corrected';
    previous: string;
    converted: string;
  } | null>(null);

  // Refs for audio callbacks, serialized auto-save & reconnection (avoid stale closures)
  const wsRef = useRef<WebSocket | null>(null);
  const wsAuthenticatedRef = useRef(false);
  const transportModeRef = useRef<'ws' | 'http-chunk'>('ws');
  const httpChunkUrlRef = useRef<string>('/api/ai/live-chunk');
  const httpPreRollFrameRef = useRef<Int16Array | null>(null);
  const httpBufferedPcmRef = useRef<Int16Array[]>([]);
  const httpBufferedSamplesRef = useRef(0);
  const httpHasSpeechRef = useRef(false);
  const httpLastSpeechAtRef = useRef(0);
  const httpFirstSpeechAtRef = useRef(0);
  const httpPendingBatchesRef = useRef<Int16Array[][]>([]);
  const httpQueueWorkerRef = useRef<Promise<void> | null>(null);
  const httpLastTranscribeAttemptAtRef = useRef(0);
  const httpCooldownUntilRef = useRef(0);
  const httpQuotaRetryCountRef = useRef(0);
  const httpQuotaExhaustedRef = useRef(false);
  const httpQuotaTimerRef = useRef<number | null>(null);
  const httpCountdownIntervalRef = useRef<number | null>(null);
  const httpSentenceBufferRef = useRef('');
  const httpLastChunkAtRef = useRef(0);
  const httpLastFormatWordCountRef = useRef(0);
  const httpLastFormatAtRef = useRef(0);
  const httpLastProofreadAtRef = useRef(0);
  const httpAiQuotaPausedUntilRef = useRef(0);
  const statusRef = useRef<DictationStatus>('idle');
  const isPausedRef = useRef(false);
  const shouldKeepAliveRef = useRef(false);
  const activeProjIdRef = useRef<string | null>(projectId || null);
  const activeTranscriptIdRef = useRef<string | null>(transcript?.id || null);
  const lastSyncedProjectIdRef = useRef<string | null>(projectId || null);

  const originalTextRef = useRef(transcript?.originalText || '');
  const finalTextRef = useRef(transcript?.finalText || '');
  const formattedTextRef = useRef(
    transcript?.formattedText || transcript?.finalText || ''
  );
  const titleDraftRef = useRef(initialTitle || '');
  const languageModeRef = useRef<LanguageMode>(initialLanguageMode);
  const platformFormatRef = useRef<PlatformFormat>(initialPlatformFormat);
  const scriptFormatTypeRef = useRef<ScriptFormatType>(
    transcript?.scriptFormatType || 'narration'
  );
  const correctionsListRef = useRef<CorrectionItem[]>(initialCorrections);
  const textTabRef = useRef<'formatted' | 'corrected' | 'original'>('formatted');

  const editRevisionRef = useRef(0);
  const savedRevisionRef = useRef(0);
  const wsSyncedRevisionRef = useRef(0);
  const inFlightSaveRef = useRef<Promise<string | null> | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const wsSyncDebounceRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);

  const isTextareaFocusedRef = useRef(false);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const correctedTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const autoManglishEnabledRef = useRef(true);
  const manglishTimerRef = useRef<number | null>(null);
  const lastSkippedManglishRef = useRef<string>('');
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const timerIntervalRef = useRef<number | null>(null);
  const elapsedSecondsRef = useRef(0);

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const recordedPcmChunksRef = useRef<Int16Array[]>([]);
  const recordedSampleRateRef = useRef(16000);
  const preloadedRecordingRef = useRef<{
    id: string;
    blob: Blob;
    filename: string;
  } | null>(null);
  const downloadUrlsToRevokeRef = useRef<string[]>([]);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveScrollRef = useRef<HTMLDivElement | null>(null);

  const updateStatus = (next: DictationStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  useEffect(() => {
    activeTranscriptIdRef.current = activeTranscriptId;
  }, [activeTranscriptId]);

  useEffect(() => {
    textTabRef.current = textTab;
  }, [textTab]);

  useEffect(() => {
    scriptFormatTypeRef.current = scriptFormatType;
  }, [scriptFormatType]);

  useEffect(() => {
    correctionsListRef.current = correctionsList;
  }, [correctionsList]);

  useEffect(() => {
    autoManglishEnabledRef.current = autoManglishEnabled;
  }, [autoManglishEnabled]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(
        `vs_align_${activeProjId || 'default'}`,
        textAlign
      );
    }
  }, [activeProjId, textAlign]);

  useEffect(() => {
    if (statusRef.current === 'idle') {
      setVoiceTypingEnabled(defaultVoiceTypingEnabled);
    }
  }, [defaultVoiceTypingEnabled]);

  const persistLocalDraft = useCallback(
    (dirty: boolean, projIdOverride?: string | null) => {
      const targetProj =
        projIdOverride !== undefined ? projIdOverride : activeProjIdRef.current;
      const key = buildScriptDraftKey('studio', 'local', targetProj);
      writeLocalScriptDraft(key, {
        projectId: targetProj,
        transcriptId: activeTranscriptIdRef.current,
        title: titleDraftRef.current,
        languageMode: languageModeRef.current,
        platformFormat: platformFormatRef.current,
        finalText: finalTextRef.current,
        formattedText: formattedTextRef.current,
        dirty,
        updatedAt: Date.now(),
      });
    },
    []
  );

  // Sync props when switching projects while idle (never overwrite unsaved local edits)
  useEffect(() => {
    const nextProjId = projectId || null;
    const isProjectSwitch = nextProjId !== lastSyncedProjectIdRef.current;

    if (statusRef.current !== 'idle' && !isProjectSwitch) {
      return;
    }

    if (isProjectSwitch) {
      lastSyncedProjectIdRef.current = nextProjId;
      recordedPcmChunksRef.current = [];
      httpPendingBatchesRef.current = [];
      httpCooldownUntilRef.current = 0;
      httpQuotaRetryCountRef.current = 0;
      httpQuotaExhaustedRef.current = false;
      clearHttpQuotaTimers();
      setPendingAudioSeconds(0);
      setQuotaCountdownSeconds(0);
      setQuotaRetriesExhausted(false);
      setQuotaNotice(null);
      setRecordedVoiceBlob(null);
      setDownloadFallback(null);
      setVoiceDownloadError(null);
      preloadedRecordingRef.current = null;
      elapsedSecondsRef.current = 0;
      setElapsedSeconds(0);
      setFormatSuccessMsg(null);
      setDraftRecoveredMsg(null);
      setSaveErrorDetail(null);
      editRevisionRef.current = 0;
      savedRevisionRef.current = 0;
      wsSyncedRevisionRef.current = 0;
      lastSkippedManglishRef.current = '';
      setUndoManglishSnapshot(null);
      if (manglishTimerRef.current) {
        window.clearTimeout(manglishTimerRef.current);
        manglishTimerRef.current = null;
      }
      if (typeof window !== 'undefined') {
        const savedAlign = window.localStorage.getItem(
          `vs_align_${nextProjId || 'default'}`
        );
        setTextAlign(
          savedAlign === 'center' || savedAlign === 'right'
            ? savedAlign
            : 'left'
        );
      }
    }

    setActiveProjId(nextProjId);
    activeProjIdRef.current = nextProjId;
    setActiveTranscriptId(transcript?.id || null);
    activeTranscriptIdRef.current = transcript?.id || null;

    const hasUnsavedLocalEdits =
      editRevisionRef.current > savedRevisionRef.current;
    const draftKey = buildScriptDraftKey('studio', 'local', nextProjId);
    const localDraft = readLocalScriptDraft(draftKey);
    const dbUpdatedMs = transcript?.updatedAt
      ? new Date(transcript.updatedAt).getTime()
      : 0;
    const dbFormatted =
      transcript?.formattedText || transcript?.finalText || '';
    const dbFinal = transcript?.finalText || '';
    const localDraftBody = (
      localDraft?.formattedText ||
      localDraft?.finalText ||
      ''
    ).trim();

    if (
      localDraft?.dirty &&
      localDraftBody &&
      (localDraft.updatedAt > dbUpdatedMs || !dbFormatted.trim()) &&
      !hasUnsavedLocalEdits
    ) {
      const recoveredFormatted =
        localDraft.formattedText || localDraft.finalText;
      const recoveredFinal = localDraft.finalText || recoveredFormatted;
      formattedTextRef.current = recoveredFormatted;
      finalTextRef.current = recoveredFinal;
      titleDraftRef.current = localDraft.title || initialTitle || '';
      setFormattedText(recoveredFormatted);
      setFinalText(recoveredFinal);
      setTitleDraft(localDraft.title || initialTitle || '');
      setWordCount(countEditorWords(recoveredFormatted));
      setDetectedLanguage(
        detectEditorLanguage(recoveredFormatted, initialLanguageMode)
      );
      editRevisionRef.current += 1;
      savedRevisionRef.current = 0;
      setSaveStatus('idle');
      setDraftRecoveredMsg(
        'Recovered unsaved script changes from your previous session and syncing to local studio...'
      );
    } else if (
      isProjectSwitch ||
      (!isTextareaFocusedRef.current &&
        !hasUnsavedLocalEdits &&
        !inFlightSaveRef.current)
    ) {
      const nextOrig = transcript?.originalText || '';
      originalTextRef.current = nextOrig;
      finalTextRef.current = dbFinal;
      formattedTextRef.current = dbFormatted;
      setOriginalText(nextOrig);
      setFinalText(dbFinal);
      setFormattedText(dbFormatted);
      setDetectedLanguage(transcript?.detectedLanguage || initialLanguageMode);
      setWordCount(transcript?.wordCount || 0);
      setSaveStatus(dbFormatted || dbFinal ? 'saved' : 'idle');

      titleDraftRef.current = initialTitle || '';
      languageModeRef.current = initialLanguageMode;
      platformFormatRef.current = initialPlatformFormat;
      setTitleDraft(initialTitle || '');
      setLanguageMode(initialLanguageMode);
      setPlatformFormat(initialPlatformFormat);
    }

    setScriptFormatType(transcript?.scriptFormatType || 'narration');
    setCorrectionsList(initialCorrections);
  }, [
    projectId,
    transcript?.id,
    transcript?.originalText,
    transcript?.finalText,
    transcript?.formattedText,
    transcript?.scriptFormatType,
    transcript?.detectedLanguage,
    transcript?.wordCount,
    transcript?.updatedAt,
    initialCorrections,
    initialLanguageMode,
    initialPlatformFormat,
    initialTitle,
  ]);

  // Auto-scroll live transcript view as words stream in
  useEffect(() => {
    if (liveScrollRef.current && status === 'listening') {
      liveScrollRef.current.scrollTop = liveScrollRef.current.scrollHeight;
    }
  }, [finalText, formattedText, interimText, status]);

  const stopAudioPipeline = useCallback(() => {
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (silentGainRef.current) {
      silentGainRef.current.disconnect();
      silentGainRef.current = null;
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    analyserRef.current = null;
  }, []);

  const stopTimers = useCallback(() => {
    if (timerIntervalRef.current) {
      window.clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    const analyser = analyserRef.current;
    if (!canvas || !analyser) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      if (!analyserRef.current) return;
      animFrameRef.current = requestAnimationFrame(render);
      analyser.getByteTimeDomainData(dataArray);

      const width = canvas.width;
      const height = canvas.height;
      ctx.clearRect(0, 0, width, height);

      ctx.lineWidth = 2;
      ctx.strokeStyle = isPausedRef.current ? '#94a3b8' : '#4f46e5';
      ctx.beginPath();

      const sliceWidth = width / bufferLength;
      let x = 0;
      for (let i = 0; i < bufferLength; i++) {
        const v = dataArray[i] / 128.0;
        const y = (v * height) / 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        x += sliceWidth;
      }
      ctx.lineTo(width, height / 2);
      ctx.stroke();
    };
    render();
  }, []);

  const applyHttpTranscribedChunk = useCallback(
    async (chunkText: string, detectedLangHint?: string) => {
      const cleaned = chunkText.trim();
      if (!cleaned) return;

      const now = Date.now();
      const pauseMs =
        httpLastChunkAtRef.current > 0 ? now - httpLastChunkAtRef.current : 0;
      httpLastChunkAtRef.current = now;

      const nextOrig = appendSpokenTextLocal(originalTextRef.current, cleaned);
      originalTextRef.current = nextOrig;
      setOriginalText(nextOrig);

      const nextFormatted = appendLiveParagraphChunk(
        formattedTextRef.current || finalTextRef.current,
        cleaned,
        { pauseMs }
      );
      const nextFinal = appendLiveParagraphChunk(
        finalTextRef.current || formattedTextRef.current,
        cleaned,
        { pauseMs }
      );

      formattedTextRef.current = nextFormatted;
      finalTextRef.current = nextFinal;
      setFormattedText(nextFormatted);
      setFinalText(nextFinal);

      const nextWords = countEditorWords(nextFormatted);
      const nextLang = detectEditorLanguage(
        nextFormatted,
        detectedLangHint || languageModeRef.current
      );
      setWordCount(nextWords);
      setDetectedLanguage(nextLang);
      editRevisionRef.current += 1;
      savedRevisionRef.current = editRevisionRef.current;
      wsSyncedRevisionRef.current = editRevisionRef.current;
      persistLocalDraft(false, activeProjIdRef.current);
      setSaveStatus('saved');

      const basis = nextFormatted || nextFinal || nextOrig;
      const persistedLang = detectTextLanguage(basis);
      if (activeTranscriptIdRef.current) {
        await updateTranscript(activeTranscriptIdRef.current, {
          originalText: nextOrig,
          finalText: nextFinal,
          formattedText: nextFormatted,
          scriptFormatType: scriptFormatTypeRef.current,
          detectedLanguage: persistedLang,
          wordCount: countWords(basis),
          segmentsJson: buildParagraphSegments(basis),
        }).catch(() => undefined);
      }

      // Trigger non-blocking sentence proofreading & periodic formatting conservatively in HTTP mode
      // so background helpers never compete with live transcription quota.
      if (
        Date.now() < httpAiQuotaPausedUntilRef.current ||
        Date.now() < httpCooldownUntilRef.current ||
        httpPendingBatchesRef.current.length > 0
      ) {
        return;
      }

      httpSentenceBufferRef.current = appendSpokenTextLocal(
        httpSentenceBufferRef.current,
        cleaned
      );
      const bufferWords = countWords(httpSentenceBufferRef.current);
      const hasSentenceEnd = /[.?!\u0964\n]$/.test(
        httpSentenceBufferRef.current
      );

      if (
        ((hasSentenceEnd && bufferWords >= 12) || bufferWords >= 32) &&
        now - httpLastProofreadAtRef.current >= 30_000
      ) {
        httpLastProofreadAtRef.current = now;
        const chunkToProofread = httpSentenceBufferRef.current;
        httpSentenceBufferRef.current = '';
        void fetch('/api/ai/proofread', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: chunkToProofread,
            languageHint: persistedLang,
            mode: 'live',
          }),
        })
          .then(async (res) => {
            if (res.status === 429) {
              httpAiQuotaPausedUntilRef.current = Date.now() + 3 * 60 * 1000;
              return;
            }
            if (!res.ok) return;
            const data = (await res.json()) as {
              corrections?: Array<{
                category: CorrectionItem['category'];
                originalSnippet: string;
                suggestedSnippet: string;
                reason: string;
                isUncertain: boolean;
              }>;
            };
            if (
              Array.isArray(data.corrections) &&
              data.corrections.length > 0 &&
              activeProjIdRef.current &&
              activeTranscriptIdRef.current
            ) {
              const saved = await replaceCorrectionsForTranscript(
                activeProjIdRef.current,
                activeTranscriptIdRef.current,
                data.corrections,
                { appendOnly: true }
              );
              setCorrectionsList(saved);
            }
          })
          .catch(() => undefined);
      }

      const wordsSinceFormat = nextWords - httpLastFormatWordCountRef.current;
      if (
        nextWords >= 20 &&
        wordsSinceFormat >= 45 &&
        now - httpLastFormatAtRef.current >= 60_000 &&
        editRevisionRef.current <= wsSyncedRevisionRef.current
      ) {
        httpLastFormatWordCountRef.current = nextWords;
        httpLastFormatAtRef.current = now;
        const snapshotAtStart = nextFinal;
        const revAtStart = editRevisionRef.current;
        void fetch('/api/ai/format', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: snapshotAtStart,
            languageMode: persistedLang,
            platformFormat: platformFormatRef.current,
            mode: 'live',
          }),
        })
          .then(async (res) => {
            if (res.status === 429) {
              httpAiQuotaPausedUntilRef.current = Date.now() + 3 * 60 * 1000;
              return;
            }
            if (!res.ok) return;
            const data = (await res.json()) as {
              formattedText?: string;
              detectedFormat?: ScriptFormatType;
            };
            if (
              typeof data.formattedText === 'string' &&
              data.formattedText.trim() &&
              editRevisionRef.current === revAtStart
            ) {
              formattedTextRef.current = data.formattedText;
              setFormattedText(data.formattedText);
              if (data.detectedFormat) {
                setScriptFormatType(data.detectedFormat);
              }
              if (activeTranscriptIdRef.current) {
                await updateTranscript(activeTranscriptIdRef.current, {
                  formattedText: data.formattedText,
                  scriptFormatType:
                    data.detectedFormat || scriptFormatTypeRef.current,
                }).catch(() => undefined);
              }
            }
          })
          .catch(() => undefined);
      }
    },
    [persistLocalDraft]
  );

  const clearHttpQuotaTimers = useCallback(() => {
    if (httpQuotaTimerRef.current) {
      window.clearTimeout(httpQuotaTimerRef.current);
      httpQuotaTimerRef.current = null;
    }
    if (httpCountdownIntervalRef.current) {
      window.clearInterval(httpCountdownIntervalRef.current);
      httpCountdownIntervalRef.current = null;
    }
  }, []);

  const syncPendingAudioState = useCallback((extraSamples = 0) => {
    const total =
      countQueuedPcmSamples(httpPendingBatchesRef.current) + extraSamples;
    setPendingAudioSeconds(total > 0 ? estimatePcmSeconds(total) : 0);
    return total;
  }, []);

  const processHttpAudioQueueRef = useRef<
    ((opts?: { manualOverride?: boolean; allowImmediateIfReady?: boolean }) => Promise<void>) | null
  >(null);

  const scheduleHttpQueueWakeup = useCallback(
    (delayMs: number, options?: { isQuotaBackoff?: boolean; bufferedSamples?: number }) => {
      clearHttpQuotaTimers();
      const safeDelayMs = Math.max(500, delayMs);
      const targetAt = Date.now() + safeDelayMs;

      if (options?.isQuotaBackoff) {
        const updateCountdown = () => {
          const leftSec = Math.max(0, Math.ceil((targetAt - Date.now()) / 1000));
          setQuotaCountdownSeconds(leftSec);
          const bufferedSec = estimatePcmSeconds(
            options.bufferedSamples ??
              countQueuedPcmSamples(httpPendingBatchesRef.current)
          );
          setQuotaNotice(
            formatQuotaCooldownMessage({
              countdownSeconds: leftSec,
              bufferedSeconds: bufferedSec,
              retriesExhausted: false,
            })
          );
          if (leftSec <= 0 && httpCountdownIntervalRef.current) {
            window.clearInterval(httpCountdownIntervalRef.current);
            httpCountdownIntervalRef.current = null;
          }
        };
        updateCountdown();
        httpCountdownIntervalRef.current = window.setInterval(
          updateCountdown,
          1000
        );
      }

      httpQuotaTimerRef.current = window.setTimeout(() => {
        httpQuotaTimerRef.current = null;
        if (httpCountdownIntervalRef.current) {
          window.clearInterval(httpCountdownIntervalRef.current);
          httpCountdownIntervalRef.current = null;
        }
        setQuotaCountdownSeconds(0);
        void processHttpAudioQueueRef.current?.({
          allowImmediateIfReady: true,
        });
      }, safeDelayMs);
    },
    [clearHttpQuotaTimers]
  );

  const processHttpAudioQueue = useCallback(
    async (options?: {
      manualOverride?: boolean;
      allowImmediateIfReady?: boolean;
    }): Promise<void> => {
      if (httpQueueWorkerRef.current) {
        return httpQueueWorkerRef.current;
      }

      const run = async () => {
        if (options?.manualOverride) {
          httpCooldownUntilRef.current = 0;
          httpQuotaRetryCountRef.current = 0;
          httpQuotaExhaustedRef.current = false;
          setQuotaRetriesExhausted(false);
          setQuotaCountdownSeconds(0);
          clearHttpQuotaTimers();
        }

        while (httpPendingBatchesRef.current.length > 0) {
          const now = Date.now();
          const quotaWaitMs = httpCooldownUntilRef.current - now;
          if (quotaWaitMs > 0) {
            const totalSamples = syncPendingAudioState();
            scheduleHttpQueueWakeup(quotaWaitMs, {
              isQuotaBackoff: true,
              bufferedSamples: totalSamples,
            });
            break;
          }

          if (!options?.manualOverride && httpLastTranscribeAttemptAtRef.current > 0) {
            const elapsedSinceLast = now - httpLastTranscribeAttemptAtRef.current;
            const pacingWaitMs = LIVE_MIN_REQUEST_INTERVAL_MS - elapsedSinceLast;
            if (pacingWaitMs > 0) {
              const totalSamples = syncPendingAudioState();
              const bufferedSec = estimatePcmSeconds(totalSamples);
              setQuotaNotice(
                `Buffering speech (${bufferedSec}s ready) to stay within the 3 requests/min Gemini transcription rate limit...`
              );
              scheduleHttpQueueWakeup(pacingWaitMs, {
                isQuotaBackoff: false,
                bufferedSamples: totalSamples,
              });
              break;
            }
          }

          const { batch, poppedBatches, remaining, totalSamples } =
            takeCoalescedPcmBatch(httpPendingBatchesRef.current);
          if (batch.length === 0 || totalSamples === 0) {
            httpPendingBatchesRef.current = remaining;
            syncPendingAudioState();
            continue;
          }

          const wavBlob = encodeInt16ChunksToWavBlob(
            batch,
            LIVE_AUDIO_SAMPLE_RATE
          );
          if (wavBlob.size <= 44) {
            httpPendingBatchesRef.current = remaining;
            syncPendingAudioState();
            continue;
          }

          httpPendingBatchesRef.current = remaining;
          syncPendingAudioState(totalSamples);
          setIsFlushingPendingAudio(true);
          setInterimText(
            `Transcribing ${estimatePcmSeconds(totalSamples)}s speech batch...`
          );

          const targetEndpoint =
            httpChunkUrlRef.current || '/api/ai/live-chunk';
          httpLastTranscribeAttemptAtRef.current = Date.now();

          try {
            const form = new FormData();
            form.append('audio', wavBlob, 'live-chunk.wav');
            form.append('languageMode', languageModeRef.current);
            const recentWords = (
              finalTextRef.current ||
              formattedTextRef.current ||
              originalTextRef.current
            ).slice(-160);
            if (recentWords) {
              form.append('previousContext', recentWords);
            }

            const res = await fetch(targetEndpoint, {
              method: 'POST',
              body: form,
            });
            const data = await parseJsonResponse<{
              text?: string;
              empty?: boolean;
              detectedLanguage?: string;
            }>(res, 'Live speech transcription failed.');

            httpQuotaRetryCountRef.current = 0;
            httpQuotaExhaustedRef.current = false;
            setQuotaRetriesExhausted(false);
            setQuotaCountdownSeconds(0);
            setQuotaNotice(null);
            setErrorMsg(null);
            if (errorCategory === 'ai') {
              setErrorCategory(null);
            }
            syncPendingAudioState();

            if (data.text && data.text.trim()) {
              await applyHttpTranscribedChunk(
                data.text.trim(),
                data.detectedLanguage
              );
            }
          } catch (err: unknown) {
            // Lossless preservation: always restore failed audio batch to the front of the queue!
            httpPendingBatchesRef.current = [
              ...poppedBatches,
              ...httpPendingBatchesRef.current,
            ];
            const bufferedSamples = syncPendingAudioState();
            const bufferedSeconds = estimatePcmSeconds(bufferedSamples);

            const apiErr = err instanceof HttpApiError ? err : null;
            const msg =
              err instanceof Error
                ? err.message
                : 'Live dictation request failed.';
            const lower = msg.toLowerCase();
            const isQuotaError =
              apiErr?.status === 429 ||
              apiErr?.code === 'RESOURCE_EXHAUSTED' ||
              lower.includes('resource_exhausted') ||
              lower.includes('quota') ||
              lower.includes('rate limit') ||
              lower.includes('429');

            if (isQuotaError) {
              const attempt = httpQuotaRetryCountRef.current;
              httpQuotaRetryCountRef.current = attempt + 1;

              const waitSec = computeQuotaBackoffSeconds(
                attempt,
                apiErr?.retryAfterSeconds
              );
              httpCooldownUntilRef.current = Date.now() + waitSec * 1000;

              if (attempt >= LIVE_MAX_AUTO_QUOTA_RETRIES) {
                httpQuotaExhaustedRef.current = true;
                setQuotaRetriesExhausted(true);
                setQuotaCountdownSeconds(0);
                setQuotaNotice(
                  formatQuotaCooldownMessage({
                    countdownSeconds: 0,
                    bufferedSeconds,
                    retriesExhausted: true,
                  })
                );
              } else {
                setQuotaRetriesExhausted(false);
                scheduleHttpQueueWakeup(waitSec * 1000, {
                  isQuotaBackoff: true,
                  bufferedSamples,
                });
              }
              break;
            }

            const isConfigOrAuthError =
              apiErr?.status === 401 ||
              apiErr?.status === 403 ||
              apiErr?.status === 503 ||
              apiErr?.code === 'AI_UNCONFIGURED' ||
              apiErr?.code === 'API_KEY_INVALID' ||
              lower.includes('api key') ||
              lower.includes('not configured');

            if (isConfigOrAuthError) {
              shouldKeepAliveRef.current = false;
              wsAuthenticatedRef.current = false;
              setErrorCategory('ai');
              setErrorMsg(msg);
              updateStatus('error');
              break;
            }

            setErrorCategory('network');
            setErrorMsg(
              `${msg} (${bufferedSeconds}s of spoken audio remains safely buffered — click "Transcribe Buffered Audio" to retry.)`
            );
            break;
          } finally {
            setIsFlushingPendingAudio(false);
            setInterimText('');
          }
        }
      };

      const workerPromise = run().finally(() => {
        if (httpQueueWorkerRef.current === workerPromise) {
          httpQueueWorkerRef.current = null;
        }
      });
      httpQueueWorkerRef.current = workerPromise;
      return workerPromise;
    },
    [
      applyHttpTranscribedChunk,
      clearHttpQuotaTimers,
      errorCategory,
      scheduleHttpQueueWakeup,
      syncPendingAudioState,
    ]
  );

  useEffect(() => {
    processHttpAudioQueueRef.current = processHttpAudioQueue;
  }, [processHttpAudioQueue]);

  const flushHttpAudioBuffer = useCallback(
    (force = false): Promise<void> => {
      const now = Date.now();
      const canFlush = shouldFlushLiveAudioBatch({
        hasSpeech: httpHasSpeechRef.current,
        bufferedSamples: httpBufferedSamplesRef.current,
        utteranceDurationMs: httpFirstSpeechAtRef.current
          ? now - httpFirstSpeechAtRef.current
          : 0,
        silenceDurationMs: httpLastSpeechAtRef.current
          ? now - httpLastSpeechAtRef.current
          : 0,
        force,
      });

      if (!canFlush || httpBufferedPcmRef.current.length === 0) {
        if (force) {
          httpBufferedPcmRef.current = [];
          httpBufferedSamplesRef.current = 0;
          httpHasSpeechRef.current = false;
          httpFirstSpeechAtRef.current = 0;
          httpLastSpeechAtRef.current = 0;
        }
        return httpPendingBatchesRef.current.length > 0 && force
          ? processHttpAudioQueue()
          : httpQueueWorkerRef.current ?? Promise.resolve();
      }

      const chunksToQueue = httpBufferedPcmRef.current;
      httpBufferedPcmRef.current = [];
      httpBufferedSamplesRef.current = 0;
      httpHasSpeechRef.current = false;
      httpFirstSpeechAtRef.current = 0;
      httpLastSpeechAtRef.current = 0;

      httpPendingBatchesRef.current = [
        ...httpPendingBatchesRef.current,
        chunksToQueue,
      ];
      syncPendingAudioState();

      return processHttpAudioQueue();
    },
    [processHttpAudioQueue, syncPendingAudioState]
  );

  const ensureLocalLiveProjectReady = useCallback(async () => {
    if (!activeProjIdRef.current || !activeTranscriptIdRef.current) {
      const ensured = await ensureProjectAndTranscriptForLive({
        projectId: activeProjIdRef.current,
        title: titleDraftRef.current.trim() || undefined,
        languageMode: languageModeRef.current,
        platformFormat: platformFormatRef.current,
      });
      if (ensured.project.id !== activeProjIdRef.current) {
        removeLocalScriptDraft(buildScriptDraftKey('studio', 'local', null));
      }
      activeProjIdRef.current = ensured.project.id;
      lastSyncedProjectIdRef.current = ensured.project.id;
      setActiveProjId(ensured.project.id);
      activeTranscriptIdRef.current = ensured.transcript.id;
      setActiveTranscriptId(ensured.transcript.id);
      if (!projectId && onProjectCreated) {
        onProjectCreated(ensured.project.id);
      }
    }
  }, [onProjectCreated, projectId]);

  const openWebSocketSession = useCallback(
    async (explicitWsUrl?: string): Promise<void> => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setErrorCategory('network');
        throw new Error(
          'You are offline. Connect to the internet to start live voice dictation.'
        );
      }

      await ensureLocalLiveProjectReady();

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl =
        explicitWsUrl && explicitWsUrl.trim()
          ? explicitWsUrl.trim()
          : `${protocol}//${window.location.host}/ws/dictation`;

      return new Promise<void>((resolve, reject) => {
        transportModeRef.current = 'ws';
        wsAuthenticatedRef.current = false;
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        let settled = false;

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: 'start',
              languageMode: languageModeRef.current,
              platformFormat: platformFormatRef.current,
              originalText: originalTextRef.current,
              finalText: finalTextRef.current || formattedTextRef.current,
              formattedText: formattedTextRef.current || finalTextRef.current,
              scriptFormatType: scriptFormatTypeRef.current,
              segments: buildParagraphSegments(
                formattedTextRef.current ||
                  finalTextRef.current ||
                  originalTextRef.current
              ),
              existingCorrectionKeys: correctionsListRef.current.map(
                (c) => `${c.originalSnippet}:::${c.suggestedSnippet}`
              ),
            })
          );
        };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          wsAuthenticatedRef.current = true;
          reconnectAttemptsRef.current = 0;
          setErrorCategory(null);
          setErrorMsg(null);
          wsSyncedRevisionRef.current = editRevisionRef.current;

          if (
            typeof msg.formattedText === 'string' &&
            msg.formattedText.trim() &&
            !formattedTextRef.current.trim()
          ) {
            formattedTextRef.current = msg.formattedText;
            setFormattedText(msg.formattedText);
          }
          if (typeof msg.scriptFormatType === 'string') {
            setScriptFormatType(msg.scriptFormatType as ScriptFormatType);
          }

          updateStatus(isPausedRef.current ? 'paused' : 'listening');
          if (!settled) {
            settled = true;
            resolve();
          }
        } else if (msg.type === 'interim') {
          setInterimText((msg.text as string) || '');
        } else if (msg.type === 'final') {
          setInterimText('');
          const chunkText =
            typeof msg.text === 'string' ? msg.text.trim() : '';
          const hasConcurrentManualEdits =
            editRevisionRef.current > wsSyncedRevisionRef.current;

          if (typeof msg.originalText === 'string' && msg.originalText.trim()) {
            originalTextRef.current = msg.originalText;
            setOriginalText(msg.originalText);
          }

          if (hasConcurrentManualEdits && chunkText) {
            const mergedFormatted = appendLiveParagraphChunk(
              formattedTextRef.current,
              chunkText
            );
            const mergedFinal = appendLiveParagraphChunk(
              finalTextRef.current || formattedTextRef.current,
              chunkText
            );
            formattedTextRef.current = mergedFormatted;
            finalTextRef.current = mergedFinal;
            setFormattedText(mergedFormatted);
            setFinalText(mergedFinal);
            const nextWords = countEditorWords(mergedFormatted);
            const nextLang = detectEditorLanguage(
              mergedFormatted,
              languageModeRef.current
            );
            setWordCount(nextWords);
            setDetectedLanguage(nextLang);
            editRevisionRef.current += 1;
            wsSyncedRevisionRef.current = editRevisionRef.current;
            persistLocalDraft(true, activeProjIdRef.current);

            if (activeTranscriptIdRef.current) {
              void updateTranscript(activeTranscriptIdRef.current, {
                originalText: originalTextRef.current,
                finalText: mergedFinal,
                formattedText: mergedFormatted,
                detectedLanguage: detectTextLanguage(mergedFormatted),
                wordCount: countWords(mergedFormatted),
                segmentsJson: buildParagraphSegments(mergedFormatted),
              }).catch(() => undefined);
            }

            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'sync_text',
                  finalText: mergedFinal,
                  formattedText: mergedFormatted,
                })
              );
            }
          } else {
            if (
              typeof msg.finalText === 'string' &&
              (msg.finalText.trim() || !finalTextRef.current.trim())
            ) {
              finalTextRef.current = msg.finalText;
              setFinalText(msg.finalText);
            }
            if (
              typeof msg.formattedText === 'string' &&
              (msg.formattedText.trim() || !formattedTextRef.current.trim())
            ) {
              formattedTextRef.current = msg.formattedText;
              setFormattedText(msg.formattedText);
            }
            if (typeof msg.scriptFormatType === 'string') {
              setScriptFormatType(msg.scriptFormatType as ScriptFormatType);
            }
            if (typeof msg.detectedLanguage === 'string') {
              setDetectedLanguage(msg.detectedLanguage);
            }
            if (typeof msg.wordCount === 'number') {
              setWordCount(msg.wordCount);
            }
            savedRevisionRef.current = editRevisionRef.current;
            wsSyncedRevisionRef.current = editRevisionRef.current;
            persistLocalDraft(false, activeProjIdRef.current);
            setSaveStatus('saved');

            if (activeTranscriptIdRef.current) {
              const basis =
                formattedTextRef.current ||
                finalTextRef.current ||
                originalTextRef.current;
              void updateTranscript(activeTranscriptIdRef.current, {
                originalText: originalTextRef.current,
                finalText: finalTextRef.current,
                formattedText: formattedTextRef.current,
                scriptFormatType:
                  (msg.scriptFormatType as ScriptFormatType) ||
                  scriptFormatTypeRef.current,
                detectedLanguage:
                  typeof msg.detectedLanguage === 'string'
                    ? msg.detectedLanguage
                    : detectTextLanguage(basis),
                wordCount:
                  typeof msg.wordCount === 'number'
                    ? msg.wordCount
                    : countWords(basis),
                segmentsJson: buildParagraphSegments(basis),
              }).catch(() => undefined);
            }
          }
        } else if (msg.type === 'formatted_update') {
          if (
            typeof msg.formattedText === 'string' &&
            msg.formattedText.trim() &&
            editRevisionRef.current <= wsSyncedRevisionRef.current
          ) {
            formattedTextRef.current = msg.formattedText;
            setFormattedText(msg.formattedText);
            savedRevisionRef.current = editRevisionRef.current;
            persistLocalDraft(false, activeProjIdRef.current);
            setSaveStatus('saved');

            if (activeTranscriptIdRef.current) {
              void updateTranscript(activeTranscriptIdRef.current, {
                formattedText: msg.formattedText,
                scriptFormatType:
                  typeof msg.scriptFormatType === 'string'
                    ? (msg.scriptFormatType as ScriptFormatType)
                    : scriptFormatTypeRef.current,
              }).catch(() => undefined);
            }
          }
          if (
            typeof msg.scriptFormatType === 'string' &&
            editRevisionRef.current <= wsSyncedRevisionRef.current
          ) {
            setScriptFormatType(msg.scriptFormatType as ScriptFormatType);
          }
        } else if (msg.type === 'corrections') {
          const incoming = msg.corrections as Array<{
            category: CorrectionItem['category'];
            originalSnippet: string;
            suggestedSnippet: string;
            reason: string;
            isUncertain: boolean;
          }>;
          if (
            Array.isArray(incoming) &&
            incoming.length > 0 &&
            activeProjIdRef.current &&
            activeTranscriptIdRef.current
          ) {
            void replaceCorrectionsForTranscript(
              activeProjIdRef.current,
              activeTranscriptIdRef.current,
              incoming,
              { appendOnly: true }
            )
              .then((saved) => {
                setCorrectionsList(saved);
              })
              .catch(() => undefined);
          }
        } else if (msg.type === 'ai_notice') {
          if (typeof msg.message === 'string' && msg.message.trim()) {
            setQuotaNotice(msg.message);
          }
        } else if (
          msg.type === 'upstream_error' ||
          msg.type === 'upstream_closed'
        ) {
          wsAuthenticatedRef.current = false;
          if (shouldKeepAliveRef.current && !isPausedRef.current) {
            ws.close();
          }
        } else if (msg.type === 'error') {
          wsAuthenticatedRef.current = false;
          const errCode = typeof msg.code === 'string' ? msg.code : '';
          const message =
            (msg.message as string) || 'Live transcription error occurred.';
          const retryAfterSec =
            typeof msg.retryAfterSeconds === 'number' && msg.retryAfterSeconds > 0
              ? Math.ceil(msg.retryAfterSeconds)
              : undefined;

          if (errCode === 'RESOURCE_EXHAUSTED') {
            // Never loop WS reconnects tightly when Gemini quota is exhausted
            shouldKeepAliveRef.current = false;
            setErrorCategory('ai');
            setQuotaNotice(
              retryAfterSec
                ? `${message} Wait ${retryAfterSec}s before starting again, or continue typing manually.`
                : message
            );
            setErrorMsg(message);
            updateStatus('error');
            if (!settled) {
              settled = true;
              reject(new Error(message));
            }
            return;
          }

          const category: DictationErrorCategory =
            errCode === 'AI_UNCONFIGURED' || errCode === 'UPSTREAM_CONNECT_FAILED'
              ? 'ai'
              : errCode === 'NETWORK_ERROR'
                ? 'network'
                : 'stream';

          setErrorCategory(category);
          setErrorMsg(message);
          if (!settled) {
            settled = true;
            reject(new Error(message));
          }
        }
      };

      ws.onerror = () => {
        wsAuthenticatedRef.current = false;
        if (!settled) {
          settled = true;
          setErrorCategory('network');
          reject(
            new Error(
              'Unable to reach the live dictation service. Check your internet connection and try again.'
            )
          );
        }
      };

      ws.onclose = () => {
        wsAuthenticatedRef.current = false;
        if (wsRef.current === ws) {
          wsRef.current = null;
        }

        if (!settled) {
          settled = true;
          setErrorCategory('network');
          reject(
            new Error(
              'Live dictation connection closed before starting. Please try again.'
            )
          );
          return;
        }

        if (shouldKeepAliveRef.current && !isPausedRef.current) {
          if (reconnectAttemptsRef.current >= 5) {
            shouldKeepAliveRef.current = false;
            setErrorCategory('network');
            setErrorMsg(
              'Network connection lost after multiple reconnection attempts. Check your internet and click Start to continue.'
            );
            updateStatus('error');
            return;
          }
          updateStatus('reconnecting');
          const attempt = reconnectAttemptsRef.current;
          const delay = Math.min(8000, 1000 * Math.pow(2, attempt));
          reconnectAttemptsRef.current = attempt + 1;
          reconnectTimerRef.current = window.setTimeout(() => {
            if (shouldKeepAliveRef.current && !isPausedRef.current) {
              openWebSocketSession().catch((err) => {
                setErrorMsg(
                  err instanceof Error
                    ? err.message
                    : 'Reconnection attempt failed.'
                );
              });
            }
          }, delay);
        }
      };
    });
  }, [ensureLocalLiveProjectReady, persistLocalDraft]);

  const startHttpChunkDictationSession = useCallback(
    async (endpoint = '/api/ai/live-chunk'): Promise<void> => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setErrorCategory('network');
        throw new Error(
          'You are offline. Connect to the internet to start live voice dictation.'
        );
      }
      await ensureLocalLiveProjectReady();
      transportModeRef.current = 'http-chunk';
      httpChunkUrlRef.current = endpoint;
      httpPreRollFrameRef.current = null;
      httpBufferedPcmRef.current = [];
      httpBufferedSamplesRef.current = 0;
      httpHasSpeechRef.current = false;
      httpFirstSpeechAtRef.current = 0;
      httpLastSpeechAtRef.current = 0;
      httpSentenceBufferRef.current = '';
      httpLastFormatWordCountRef.current = countEditorWords(
        finalTextRef.current || formattedTextRef.current
      );
      wsAuthenticatedRef.current = true;
      reconnectAttemptsRef.current = 0;
      wsSyncedRevisionRef.current = editRevisionRef.current;
      setErrorCategory(null);
      setErrorMsg(null);
      updateStatus(isPausedRef.current ? 'paused' : 'listening');
    },
    [ensureLocalLiveProjectReady]
  );

  const connectLiveDictationSession = useCallback(async (): Promise<void> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorCategory('network');
      throw new Error(
        'You are offline. Connect to the internet to start live voice dictation.'
      );
    }

    const envWsUrl = (
      (import.meta as unknown as { env?: Record<string, string | undefined> })
        .env?.VITE_LIVE_DICTATION_WS_URL || ''
    ).trim();

    let config: DictationTransportConfig | null = null;
    try {
      const res = await fetch('/api/live-dictation/config', {
        cache: 'no-store',
      });
      if (res.ok) {
        config = (await res.json()) as DictationTransportConfig;
      }
    } catch {
      // Ignore network discovery error; WebSocket / HTTP attempts below will report real error
    }

    if (config && !config.geminiConfigured) {
      setErrorCategory('ai');
      throw new Error(
        'AI live transcription is not configured. Please add GEMINI_API_KEY in deployment environment variables.'
      );
    }

    const resolvedChunkEndpoint =
      config?.httpChunkEndpoint || '/api/ai/live-chunk';
    const explicitWsUrl = envWsUrl || config?.wsUrl || undefined;

    if (config && !config.wsSupported && !explicitWsUrl) {
      await startHttpChunkDictationSession(resolvedChunkEndpoint);
      return;
    }

    try {
      await openWebSocketSession(explicitWsUrl);
    } catch (wsErr: unknown) {
      // On serverless hosts (like Vercel without an external WS service),
      // WebSocket upgrades fail immediately on initial handshake even though HTTPS /api/ai/live-chunk works.
      const canFallbackToHttp =
        (typeof navigator === 'undefined' || navigator.onLine) &&
        !explicitWsUrl &&
        Boolean(resolvedChunkEndpoint);

      if (canFallbackToHttp) {
        try {
          const probeRes = await fetch('/api/health', { cache: 'no-store' });
          if (probeRes.ok) {
            await startHttpChunkDictationSession(resolvedChunkEndpoint);
            return;
          }
        } catch {
          // Backend itself is unreachable -> propagate real network error
        }
      }
      throw wsErr;
    }
  }, [openWebSocketSession, startHttpChunkDictationSession]);

  const startAudioCapture = useCallback(async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorCategory('microphone');
      throw new Error(
        'Live microphone capture is not supported in this browser.'
      );
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    streamRef.current = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    let audioCtx: AudioContext;
    try {
      audioCtx = new AudioCtx({ sampleRate: 16000 });
    } catch {
      // Fallback to native hardware sampleRate; encodeFloat32ToPcm16Base64 downsamples to 16kHz
      audioCtx = new AudioCtx();
    }
    audioCtxRef.current = audioCtx;
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyserRef.current = analyser;

    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    processorRef.current = processor;

    // Silent gain node (held in ref so browsers never GC the audio graph)
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    silentGainRef.current = silentGain;

    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);

    if (
      recordedPcmChunksRef.current.length > 0 &&
      recordedSampleRateRef.current !== audioCtx.sampleRate
    ) {
      recordedPcmChunksRef.current = [];
    }
    recordedSampleRateRef.current = audioCtx.sampleRate;

    processor.onaudioprocess = (event) => {
      if (isPausedRef.current || !wsAuthenticatedRef.current) return;
      const channelData = event.inputBuffer.getChannelData(0);
      // Capture exact spoken PCM frames directly on the active audio pipeline
      recordedPcmChunksRef.current.push(float32ToInt16(channelData));

      if (transportModeRef.current === 'http-chunk') {
        const pcm16k = resampleFloat32To16kInt16(
          channelData,
          audioCtx.sampleRate
        );
        const rms = computeAudioRms(channelData);
        const now = Date.now();
        const isSpeech = rms > 0.012;

        if (isSpeech) {
          if (!httpHasSpeechRef.current) {
            httpHasSpeechRef.current = true;
            httpFirstSpeechAtRef.current = now;
            if (httpPreRollFrameRef.current) {
              httpBufferedPcmRef.current.push(httpPreRollFrameRef.current);
              httpBufferedSamplesRef.current +=
                httpPreRollFrameRef.current.length;
              httpPreRollFrameRef.current = null;
            }
          }
          httpLastSpeechAtRef.current = now;
        }

        if (httpHasSpeechRef.current) {
          httpBufferedPcmRef.current.push(pcm16k);
          httpBufferedSamplesRef.current += pcm16k.length;

          const silenceDuration = now - httpLastSpeechAtRef.current;
          const utteranceDuration = now - httpFirstSpeechAtRef.current;
          if (
            shouldFlushLiveAudioBatch({
              hasSpeech: httpHasSpeechRef.current,
              bufferedSamples: httpBufferedSamplesRef.current,
              utteranceDurationMs: utteranceDuration,
              silenceDurationMs: silenceDuration,
              force: false,
            })
          ) {
            void flushHttpAudioBuffer(false);
          }
        } else {
          // Keep 1 recent frame (~256ms) as pre-roll so word starts aren't clipped
          httpPreRollFrameRef.current = pcm16k;
        }
        return;
      }

      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const base64Pcm = encodeFloat32ToPcm16Base64(
        channelData,
        audioCtx.sampleRate
      );
      ws.send(JSON.stringify({ type: 'audio', audio: base64Pcm }));
    };

    requestAnimationFrame(drawWaveform);
  }, [drawWaveform, flushHttpAudioBuffer]);

  const saveManualDraftToDb = useCallback(
    async (options?: {
      notice?: 'saved' | 'auto';
      refresh?: boolean;
      keepalive?: boolean;
    }): Promise<string | null> => {
      if (inFlightSaveRef.current) {
        await inFlightSaveRef.current.catch(() => null);
      }

      const run = async (): Promise<string | null> => {
        const snapshotRevision = editRevisionRef.current;
        const snapshotProjId = activeProjIdRef.current;
        const snapshotTranscriptId = activeTranscriptIdRef.current;
        const snapshotTab = textTabRef.current;
        const snapshotFinal = finalTextRef.current;
        const snapshotFormatted = formattedTextRef.current;
        const snapshotTitle = titleDraftRef.current;
        const snapshotLang = languageModeRef.current;
        const snapshotPlatform = platformFormatRef.current;
        const currentBody = (
          snapshotTab === 'corrected'
            ? snapshotFinal
            : snapshotFormatted || snapshotFinal
        ).trim();

        if (!snapshotProjId && !currentBody) {
          return null;
        }

        setSaveStatus('saving');
        setSaveErrorDetail(null);
        if (options?.notice === 'saved') {
          setErrorMsg(null);
        }

        try {
          let savedProjId = snapshotProjId;

          if (!snapshotProjId || !snapshotTranscriptId) {
            const data = await saveManualScript({
              projectId: snapshotProjId || undefined,
              title: snapshotTitle.trim() || undefined,
              languageMode: snapshotLang,
              platformFormat: snapshotPlatform,
              text: snapshotFinal || snapshotFormatted,
              formattedText: snapshotFormatted || snapshotFinal,
            });

            savedProjId = data.projectId;
            if (savedProjId && savedProjId !== snapshotProjId) {
              removeLocalScriptDraft(
                buildScriptDraftKey('studio', 'local', null)
              );
            }
            lastSyncedProjectIdRef.current = savedProjId;
            activeProjIdRef.current = savedProjId;
            setActiveProjId(savedProjId);
            if (data.transcript?.id) {
              activeTranscriptIdRef.current = data.transcript.id;
              setActiveTranscriptId(data.transcript.id);
            }
            if (!projectId && onProjectCreated) {
              onProjectCreated(savedProjId);
            }
          } else {
            const payload =
              snapshotTab === 'corrected'
                ? { finalText: snapshotFinal }
                : {
                    formattedText: snapshotFormatted,
                    finalText: snapshotFormatted || snapshotFinal,
                  };
            await updateTranscript(snapshotTranscriptId, payload);
          }

          if (snapshotRevision > savedRevisionRef.current) {
            savedRevisionRef.current = snapshotRevision;
          }
          retryAttemptRef.current = 0;

          const hasMoreEdits = editRevisionRef.current > savedRevisionRef.current;
          persistLocalDraft(hasMoreEdits, savedProjId);

          if (hasMoreEdits) {
            setSaveStatus('saving');
            window.setTimeout(() => {
              void saveManualDraftToDb({ notice: 'auto', refresh: false });
            }, 60);
          } else {
            setSaveStatus('saved');
            setDraftRecoveredMsg(null);
          }

          if (options?.refresh) {
            await onRefresh();
          }
          return savedProjId;
        } catch (err: unknown) {
          const message =
            err instanceof Error ? err.message : 'Unable to save edits.';
          setSaveStatus('error');
          setSaveErrorDetail(message);
          persistLocalDraft(true, activeProjIdRef.current);
          if (options?.notice === 'saved') {
            setErrorMsg(message);
          }
          return activeProjIdRef.current;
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
    [onProjectCreated, onRefresh, persistLocalDraft, projectId]
  );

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
        void saveManualDraftToDb({ notice: 'auto', refresh: false });
      }
    }, AUTO_SAVE_DEBOUNCE_MS);
  }, [saveManualDraftToDb]);

  const markEditorDirty = useCallback(() => {
    editRevisionRef.current += 1;
    persistLocalDraft(true, activeProjIdRef.current);
    setSaveErrorDetail(null);
    setFormatSuccessMsg(null);
    scheduleDebouncedAutoSave();

    // Keep live WebSocket buffer synced when editing manually during voice dictation
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      if (wsSyncDebounceRef.current) {
        window.clearTimeout(wsSyncDebounceRef.current);
      }
      wsSyncDebounceRef.current = window.setTimeout(() => {
        wsSyncDebounceRef.current = null;
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsSyncedRevisionRef.current = editRevisionRef.current;
          wsRef.current.send(
            JSON.stringify({
              type: 'sync_text',
              finalText:
                textTabRef.current === 'corrected'
                  ? finalTextRef.current
                  : formattedTextRef.current || finalTextRef.current,
              formattedText: formattedTextRef.current || finalTextRef.current,
            })
          );
        }
      }, 250);
    }
  }, [persistLocalDraft, scheduleDebouncedAutoSave]);

  const flushPendingSaveSync = useCallback(
    (useKeepalive = true) => {
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (editRevisionRef.current <= savedRevisionRef.current) return;
      persistLocalDraft(true, activeProjIdRef.current);

      const hasTextToSave = Boolean(
        (formattedTextRef.current || finalTextRef.current).trim()
      );
      if (
        useKeepalive &&
        (activeProjIdRef.current || hasTextToSave)
      ) {
        void saveManualDraftToDb({
          notice: 'auto',
          refresh: false,
          keepalive: true,
        });
      }
    },
    [persistLocalDraft, saveManualDraftToDb]
  );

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
        void saveManualDraftToDb({ notice: 'auto', refresh: false });
      }
    }, delay);
    return () => {
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [saveManualDraftToDb, saveStatus]);

  // Flush unsaved edits on visibility change, pagehide, or browser returning online
  useEffect(() => {
    const handleOnlineSync = () => {
      if (editRevisionRef.current > savedRevisionRef.current) {
        retryAttemptRef.current = 0;
        void saveManualDraftToDb({ notice: 'auto', refresh: false });
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSaveSync(true);
      }
    };
    const handlePageHide = () => {
      flushPendingSaveSync(true);
    };

    window.addEventListener('online', handleOnlineSync);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('online', handleOnlineSync);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [flushPendingSaveSync, saveManualDraftToDb]);

  const handleStart = async () => {
    setErrorMsg(null);
    httpQuotaRetryCountRef.current = 0;
    httpQuotaExhaustedRef.current = false;
    setQuotaRetriesExhausted(false);
    if (httpPendingBatchesRef.current.length === 0) {
      setQuotaNotice(null);
      setQuotaCountdownSeconds(0);
    }
    setErrorCategory(null);
    setInterimText('');
    setRecordedVoiceBlob(null);
    setDownloadFallback(null);
    setVoiceDownloadError(null);
    setVoiceTypingEnabled(true);

    // Flush any manually typed text first so Voice Typing appends without erasing it
    if (
      editRevisionRef.current > savedRevisionRef.current ||
      (!activeProjIdRef.current &&
        Boolean((formattedTextRef.current || finalTextRef.current).trim()))
    ) {
      await saveManualDraftToDb({ refresh: false });
    }

    isPausedRef.current = false;
    shouldKeepAliveRef.current = true;
    reconnectAttemptsRef.current = 0;
    updateStatus('connecting');

    try {
      await startAudioCapture();
      await connectLiveDictationSession();
      timerIntervalRef.current = window.setInterval(() => {
        if (!isPausedRef.current && wsAuthenticatedRef.current) {
          setElapsedSeconds((prev) => {
            const next = prev + 1;
            elapsedSecondsRef.current = next;
            return next;
          });
        }
      }, 1000);
    } catch (err: unknown) {
      shouldKeepAliveRef.current = false;
      wsAuthenticatedRef.current = false;
      stopTimers();
      stopAudioPipeline();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (countInt16Samples(recordedPcmChunksRef.current) > 0) {
        setRecordedVoiceBlob(
          encodeInt16ChunksToWavBlob(
            recordedPcmChunksRef.current,
            recordedSampleRateRef.current
          )
        );
      }
      const name = (err as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setErrorCategory('microphone');
        setErrorMsg(
          'Microphone permission was denied. You can continue typing manually in the editor, or enable microphone access to use Voice Typing.'
        );
      } else if (name === 'NotFoundError') {
        setErrorCategory('microphone');
        setErrorMsg(
          'No microphone device was detected. You can continue typing manually in the editor, connect a microphone, or upload audio.'
        );
      } else {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to start live dictation.';
        setErrorMsg(message);
        setErrorCategory((prev) => {
          if (prev) return prev;
          const lower = message.toLowerCase();
          if (
            lower.includes('offline') ||
            lower.includes('network') ||
            lower.includes('fetch') ||
            lower.includes('reach')
          ) {
            return 'network';
          }
          if (lower.includes('microphone')) return 'microphone';
          return 'stream';
        });
      }
      updateStatus('error');
    }
  };

  const handlePause = () => {
    isPausedRef.current = true;
    if (countInt16Samples(recordedPcmChunksRef.current) > 0) {
      setRecordedVoiceBlob(
        encodeInt16ChunksToWavBlob(
          recordedPcmChunksRef.current,
          recordedSampleRateRef.current
        )
      );
    }
    updateStatus('paused');
    if (transportModeRef.current === 'http-chunk') {
      void flushHttpAudioBuffer(true);
    } else if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'flush' }));
    }
  };

  const handleResume = async () => {
    setErrorMsg(null);
    setErrorCategory(null);
    reconnectAttemptsRef.current = 0;
    isPausedRef.current = false;

    // Sync any manual edits made while paused so resumed voice chunks append cleanly
    if (editRevisionRef.current > savedRevisionRef.current) {
      await saveManualDraftToDb({ refresh: false });
    }

    if (transportModeRef.current === 'http-chunk') {
      wsAuthenticatedRef.current = true;
      updateStatus('listening');
      return;
    }

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsSyncedRevisionRef.current = editRevisionRef.current;
      wsRef.current.send(
        JSON.stringify({
          type: 'sync_text',
          finalText:
            textTabRef.current === 'corrected'
              ? finalTextRef.current
              : formattedTextRef.current,
          formattedText: formattedTextRef.current,
        })
      );
    }

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      updateStatus('reconnecting');
      try {
        await connectLiveDictationSession();
      } catch (err: unknown) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Unable to resume live dictation stream.'
        );
        updateStatus('error');
        return;
      }
    } else {
      updateStatus('listening');
    }
  };

  const handleStop = useCallback(async () => {
    shouldKeepAliveRef.current = false;
    isPausedRef.current = false;
    setErrorCategory(null);
    stopTimers();

    // Snapshot lossless WAV immediately so Download Audio works right away
    let wavBlob: Blob | null = null;
    if (countInt16Samples(recordedPcmChunksRef.current) > 0) {
      wavBlob = encodeInt16ChunksToWavBlob(
        recordedPcmChunksRef.current,
        recordedSampleRateRef.current
      );
      setRecordedVoiceBlob(wavBlob);
    }

    stopAudioPipeline();

    if (transportModeRef.current === 'http-chunk') {
      await flushHttpAudioBuffer(true).catch(() => undefined);
    }
    wsAuthenticatedRef.current = false;
    setInterimText('');

    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.current.close();
      } catch {
        // Ignore close errors
      }
      wsRef.current = null;
    }

    if (activeProjIdRef.current) {
      lastSyncedProjectIdRef.current = activeProjIdRef.current;
    }
    updateStatus('idle');

    // Persist original voice WAV to local browser IndexedDB in background
    if (
      wavBlob &&
      activeProjIdRef.current &&
      wavBlob.size <= 100 * 1024 * 1024
    ) {
      try {
        const cleanTitle =
          titleDraft.trim() || initialTitle || 'Live Voice Dictation';
        const wavFilename = buildAudioDownloadFilename(cleanTitle, 'audio/wav');
        await saveRecordingLocal({
          blob: wavBlob,
          title: cleanTitle,
          sourceType: 'microphone',
          mimeType: 'audio/wav',
          durationSeconds: elapsedSecondsRef.current,
          originalFilename: wavFilename,
          languageMode: languageModeRef.current,
          platformFormat: platformFormatRef.current,
          projectId: activeProjIdRef.current,
        });
      } catch (uploadErr) {
        console.warn('Unable to save voice backup locally:', uploadErr);
      }
    }

    await onRefresh();
  }, [initialTitle, onRefresh, stopAudioPipeline, stopTimers, titleDraft]);

  const handleToggleVoiceTyping = async () => {
    if (voiceTypingEnabled) {
      if (
        statusRef.current === 'connecting' ||
        statusRef.current === 'listening' ||
        statusRef.current === 'paused' ||
        statusRef.current === 'reconnecting'
      ) {
        await handleStop();
      }
      setVoiceTypingEnabled(false);
    } else {
      setErrorMsg(null);
      setErrorCategory(null);
      setVoiceTypingEnabled(true);
    }
  };

  // Reconnect immediately if browser comes back online during active dictation
  useEffect(() => {
    const handleOffline = () => {
      if (shouldKeepAliveRef.current && !isPausedRef.current) {
        wsAuthenticatedRef.current = false;
        setErrorCategory('network');
        setErrorMsg('Internet connection lost. Waiting to reconnect...');
        updateStatus('reconnecting');
      }
    };
    const handleOnline = () => {
      if (
        shouldKeepAliveRef.current &&
        !isPausedRef.current &&
        (transportModeRef.current === 'http-chunk' ||
          !wsRef.current ||
          wsRef.current.readyState !== WebSocket.OPEN)
      ) {
        setErrorMsg(null);
        setErrorCategory(null);
        reconnectAttemptsRef.current = 0;
        if (transportModeRef.current === 'http-chunk') {
          wsAuthenticatedRef.current = true;
          updateStatus('listening');
          return;
        }
        updateStatus('reconnecting');
        connectLiveDictationSession().catch((err) => {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Reconnection failed after returning online.'
          );
          updateStatus('error');
        });
      }
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [connectLiveDictationSession]);

  const flushPendingSaveSyncRef = useRef(flushPendingSaveSync);
  const stopAudioPipelineRef = useRef(stopAudioPipeline);
  const stopTimersRef = useRef(stopTimers);

  useEffect(() => {
    flushPendingSaveSyncRef.current = flushPendingSaveSync;
    stopAudioPipelineRef.current = stopAudioPipeline;
    stopTimersRef.current = stopTimers;
  }, [flushPendingSaveSync, stopAudioPipeline, stopTimers]);

  // Clean teardown strictly on unmount (never kill active live session when projectId updates)
  useEffect(() => {
    return () => {
      flushPendingSaveSyncRef.current(true);
      clearHttpQuotaTimers();
      if (wsSyncDebounceRef.current) {
        window.clearTimeout(wsSyncDebounceRef.current);
      }
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
      }
      if (manglishTimerRef.current) {
        window.clearTimeout(manglishTimerRef.current);
      }
      shouldKeepAliveRef.current = false;
      wsAuthenticatedRef.current = false;
      stopTimersRef.current();
      stopAudioPipelineRef.current();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      for (const url of downloadUrlsToRevokeRef.current) {
        URL.revokeObjectURL(url);
      }
      downloadUrlsToRevokeRef.current = [];
    };
  }, [clearHttpQuotaTimers]);

  // Proofreading & editing actions
  const handleRunManualProofread = async () => {
    let targetProjId = activeProjIdRef.current;
    if (
      editRevisionRef.current > savedRevisionRef.current ||
      !targetProjId ||
      !activeTranscriptIdRef.current
    ) {
      targetProjId = await saveManualDraftToDb({ refresh: false });
    }
    const targetTranscriptId = activeTranscriptIdRef.current;
    if (!targetProjId || !targetTranscriptId) return;

    const basisText = (
      originalTextRef.current ||
      finalTextRef.current ||
      formattedTextRef.current
    ).trim();
    if (!basisText) return;

    setIsProofreading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/ai/proofread', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: basisText,
          languageHint: detectedLanguage,
          mode: 'full',
        }),
      });
      const data = await parseJsonResponse<{
        corrections?: Array<{
          category: CorrectionItem['category'];
          originalSnippet: string;
          suggestedSnippet: string;
          reason: string;
          isUncertain: boolean;
        }>;
      }>(res, 'Proofreading failed.');

      const savedCorrections = await replaceCorrectionsForTranscript(
        targetProjId,
        targetTranscriptId,
        data.corrections || [],
        { appendOnly: false }
      );
      setCorrectionsList(savedCorrections);
      editRevisionRef.current += 1;
      savedRevisionRef.current = editRevisionRef.current;
      persistLocalDraft(false, targetProjId);
      setSaveStatus('saved');
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to proofread script.'
      );
    } finally {
      setIsProofreading(false);
    }
  };

  const handleRunFormatScript = async () => {
    const currentEditorText = (
      formattedTextRef.current ||
      finalTextRef.current ||
      originalTextRef.current
    ).trim();
    if (!currentEditorText) {
      setErrorMsg('Please type or dictate script text before formatting.');
      return;
    }

    setFormatSuccessMsg(null);
    setErrorMsg(null);
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    let targetProjId = activeProjIdRef.current;
    if (
      editRevisionRef.current > savedRevisionRef.current ||
      !targetProjId ||
      !activeTranscriptIdRef.current
    ) {
      targetProjId = await saveManualDraftToDb({ refresh: false });
    }
    const targetTranscriptId = activeTranscriptIdRef.current;
    if (!targetProjId || !targetTranscriptId) return;

    setIsFormatting(true);
    try {
      const res = await fetch('/api/ai/format', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: formattedTextRef.current || finalTextRef.current,
          languageMode: languageModeRef.current,
          platformFormat: platformFormatRef.current,
          mode: 'full',
        }),
      });
      const data = await parseJsonResponse<{
        formattedText?: string;
        detectedFormat?: ScriptFormatType;
      }>(res, 'Script formatting failed.');

      const nextFormatted =
        data.formattedText || formattedTextRef.current || finalTextRef.current;
      const nextFinal = finalTextRef.current || nextFormatted;
      const nextFormatType = data.detectedFormat || 'narration';

      await updateTranscript(targetTranscriptId, {
        formattedText: nextFormatted,
        finalText: nextFinal,
        scriptFormatType: nextFormatType,
      });

      formattedTextRef.current = nextFormatted;
      finalTextRef.current = nextFinal;
      setFormattedText(nextFormatted);
      setFinalText(nextFinal);
      setWordCount(countEditorWords(nextFormatted));
      setScriptFormatType(nextFormatType);
      editRevisionRef.current += 1;
      savedRevisionRef.current = editRevisionRef.current;
      wsSyncedRevisionRef.current = editRevisionRef.current;
      persistLocalDraft(false, targetProjId);
      setSaveStatus('saved');
      setTextTab('formatted');
      setFormatSuccessMsg(
        `Script formatted professionally${
          data.detectedFormat
            ? ` (${
                FORMAT_TYPE_LABELS[data.detectedFormat] || data.detectedFormat
              })`
            : ''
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

  const handleSingleDecision = async (
    correctionId: string,
    decision: 'accepted' | 'rejected'
  ) => {
    setBusyCorrectionId(correctionId);
    setErrorMsg(null);
    try {
      const data = await decideCorrection(correctionId, decision);
      setCorrectionsList(data.corrections);
      if (data.transcript?.finalText !== undefined) {
        finalTextRef.current = data.transcript.finalText;
        setFinalText(data.transcript.finalText);
      }
      if (
        data.transcript?.formattedText !== undefined &&
        !data.transcript.formattedText
      ) {
        const fallback = data.transcript.finalText || '';
        formattedTextRef.current = fallback;
        setFormattedText(fallback);
      }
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
    if (!activeProjId) return;
    setBusyCorrectionId('bulk');
    setErrorMsg(null);
    try {
      const data = await bulkCorrectionsAction(activeProjId, action);
      setCorrectionsList(data.corrections);
      if (data.transcript?.finalText !== undefined) {
        finalTextRef.current = data.transcript.finalText;
        setFinalText(data.transcript.finalText);
      }
      if (data.transcript?.formattedText !== undefined) {
        const nextFormatted =
          data.transcript.formattedText || data.transcript.finalText || '';
        formattedTextRef.current = nextFormatted;
        setFormattedText(nextFormatted);
      }
      if (data.transcript?.scriptFormatType) {
        setScriptFormatType(data.transcript.scriptFormatType);
      }
      editRevisionRef.current += 1;
      savedRevisionRef.current = editRevisionRef.current;
      persistLocalDraft(false, activeProjId);
      setSaveStatus('saved');
      setConfirmRestoreOpen(false);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to update corrections.'
      );
    } finally {
      setBusyCorrectionId(null);
    }
  };

  const handleSaveManualEdit = () => {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    return saveManualDraftToDb({ notice: 'saved', refresh: true });
  };

  const handleRetrySave = () => {
    retryAttemptRef.current = 0;
    void saveManualDraftToDb({ notice: 'saved', refresh: false });
  };

  const runManglishConversion = useCallback(
    async (options: { force?: boolean; tab?: 'formatted' | 'corrected' } = {}) => {
      const targetTab =
        options.tab ??
        (textTabRef.current === 'corrected' ? 'corrected' : 'formatted');
      const snapshot =
        targetTab === 'corrected'
          ? finalTextRef.current
          : formattedTextRef.current;

      if (!snapshot.trim()) return;
      const lang = languageModeRef.current;
      if (!options.force && !hasLikelyManglish(snapshot, lang)) {
        return;
      }
      if (!options.force && snapshot === lastSkippedManglishRef.current) {
        return;
      }

      setIsTransliterating(true);
      try {
        let convertedText = snapshot;
        let changed = false;

        try {
          const res = await fetch('/api/ai/transliterate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: snapshot,
              languageMode: lang,
              force: Boolean(options.force),
            }),
          });
          if (res.ok) {
            const data = await parseJsonResponse<{
              convertedText?: string;
              changed?: boolean;
            }>(res, 'Transliteration failed.');
            if (typeof data.convertedText === 'string' && data.convertedText.trim()) {
              convertedText = data.convertedText;
              changed = Boolean(data.changed) && convertedText !== snapshot;
            }
          } else {
            const fb = fallbackManglishToMalayalam(snapshot);
            convertedText = fb;
            changed = fb !== snapshot;
          }
        } catch {
          const fb = fallbackManglishToMalayalam(snapshot);
          convertedText = fb;
          changed = fb !== snapshot;
        }

        if (!changed || !convertedText.trim()) {
          lastSkippedManglishRef.current =
            targetTab === 'corrected'
              ? finalTextRef.current
              : formattedTextRef.current;
          return;
        }

        const current =
          targetTab === 'corrected'
            ? finalTextRef.current
            : formattedTextRef.current;
        const activeNode =
          targetTab === 'corrected'
            ? correctedTextareaRef.current
            : editorTextareaRef.current;
        const prevSelEnd = activeNode?.selectionEnd ?? current.length;

        let nextMerged: string | null = null;
        if (current === snapshot) {
          nextMerged = convertedText;
        } else if (current.startsWith(snapshot)) {
          const tail = current.slice(snapshot.length);
          const needsSpace =
            tail.length > 0 &&
            !/^\s/.test(tail) &&
            !/\s$/.test(convertedText) &&
            /\s$/.test(snapshot);
          nextMerged = convertedText + (needsSpace ? ' ' : '') + tail;
        }

        if (!nextMerged) {
          return;
        }

        if (targetTab === 'corrected') {
          finalTextRef.current = nextMerged;
          setFinalText(nextMerged);
        } else {
          formattedTextRef.current = nextMerged;
          finalTextRef.current = nextMerged;
          setFormattedText(nextMerged);
          setFinalText(nextMerged);
        }

        setWordCount(countEditorWords(nextMerged));
        setDetectedLanguage(
          detectEditorLanguage(nextMerged, languageModeRef.current)
        );
        setUndoManglishSnapshot({
          tab: targetTab,
          previous: snapshot,
          converted: convertedText,
        });
        markEditorDirty();

        window.requestAnimationFrame(() => {
          const node =
            targetTab === 'corrected'
              ? correctedTextareaRef.current
              : editorTextareaRef.current;
          if (!node || document.activeElement !== node) return;
          const delta = convertedText.length - snapshot.length;
          const nextCursor = Math.max(
            0,
            Math.min(nextMerged!.length, prevSelEnd + delta)
          );
          node.setSelectionRange(nextCursor, nextCursor);
        });
      } finally {
        setIsTransliterating(false);
      }
    },
    [markEditorDirty]
  );

  const scheduleAutoManglish = useCallback(
    (nextText: string, tab: 'formatted' | 'corrected') => {
      if (manglishTimerRef.current) {
        window.clearTimeout(manglishTimerRef.current);
        manglishTimerRef.current = null;
      }
      if (!autoManglishEnabledRef.current || languageModeRef.current === 'en') {
        return;
      }
      if (!hasLikelyManglish(nextText, languageModeRef.current)) {
        return;
      }
      const endedBoundary = /[\s.,?!;\n]$/.test(nextText);
      const delayMs = endedBoundary ? 420 : 850;
      manglishTimerRef.current = window.setTimeout(() => {
        manglishTimerRef.current = null;
        void runManglishConversion({ force: false, tab });
      }, delayMs);
    },
    [runManglishConversion]
  );

  const handleUndoManglish = () => {
    if (!undoManglishSnapshot) return;
    if (manglishTimerRef.current) {
      window.clearTimeout(manglishTimerRef.current);
      manglishTimerRef.current = null;
    }
    const { tab, previous, converted } = undoManglishSnapshot;
    const current =
      tab === 'corrected' ? finalTextRef.current : formattedTextRef.current;
    const restored = current.startsWith(converted)
      ? previous + current.slice(converted.length)
      : previous;
    lastSkippedManglishRef.current = restored;

    if (tab === 'corrected') {
      finalTextRef.current = restored;
      setFinalText(restored);
    } else {
      formattedTextRef.current = restored;
      finalTextRef.current = restored;
      setFormattedText(restored);
      setFinalText(restored);
    }
    setWordCount(countEditorWords(restored));
    setDetectedLanguage(detectEditorLanguage(restored, languageModeRef.current));
    setUndoManglishSnapshot(null);
    markEditorDirty();

    window.requestAnimationFrame(() => {
      const node =
        tab === 'corrected'
          ? correctedTextareaRef.current
          : editorTextareaRef.current;
      node?.focus();
    });
  };

  const handleCopy = async (text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 1800);
  };

  const triggerBlobDownload = (blob: Blob, filename: string): string => {
    const audioMime = resolveAudioMimeType(blob.type, filename);
    const typedBlob =
      blob.type === audioMime ? blob : new Blob([blob], { type: audioMime });
    const objectUrl = URL.createObjectURL(typedBlob);
    downloadUrlsToRevokeRef.current.push(objectUrl);

    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    link.rel = 'noopener noreferrer';
    link.style.position = 'fixed';
    link.style.left = '-9999px';
    link.style.top = '0';
    link.style.opacity = '0';
    link.setAttribute('aria-hidden', 'true');
    document.body.appendChild(link);
    link.click();

    window.setTimeout(() => {
      if (link.parentNode) {
        link.parentNode.removeChild(link);
      }
      URL.revokeObjectURL(objectUrl);
      downloadUrlsToRevokeRef.current = downloadUrlsToRevokeRef.current.filter(
        (u) => u !== objectUrl
      );
    }, 60_000);

    return objectUrl;
  };

  const linkedRecording =
    (transcript?.recordingId
      ? recordings.find((r) => r.id === transcript.recordingId)
      : undefined) || recordings[0];

  // Preload local-saved audio in background so mobile & Safari downloads fire synchronously on tap
  useEffect(() => {
    if (
      !linkedRecording ||
      recordedVoiceBlob ||
      linkedRecording.fileSizeBytes > 30 * 1024 * 1024 ||
      preloadedRecordingRef.current?.id === linkedRecording.id
    ) {
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const stored = await getRecordingWithBlob(linkedRecording.id);
        if (!stored?.blob || cancelled) return;
        const mime = resolveAudioMimeType(
          linkedRecording.mimeType || stored.blob.type,
          linkedRecording.originalFilename
        );
        const filename = buildAudioDownloadFilename(
          linkedRecording.title || titleDraft.trim() || initialTitle,
          mime,
          linkedRecording.originalFilename
        );
        preloadedRecordingRef.current = {
          id: linkedRecording.id,
          blob:
            stored.blob.type === mime
              ? stored.blob
              : new Blob([stored.blob], { type: mime }),
          filename,
        };
      } catch {
        // Silent background preload; on-click handler will report real errors if clicked
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialTitle, linkedRecording, recordedVoiceBlob, titleDraft]);

  const hasGeneratedText = Boolean(
    (originalText || finalText || formattedText).trim()
  );
  const hasVoiceAudio = Boolean(
    (recordedVoiceBlob && recordedVoiceBlob.size > 44) ||
      countInt16Samples(recordedPcmChunksRef.current) > 0 ||
      linkedRecording
  );

  const handleDownloadVoice = async () => {
    setErrorMsg(null);
    setVoiceDownloadError(null);
    setDownloadFallback(null);

    if (recordedVoiceBlob && recordedVoiceBlob.size > 44) {
      const filename = buildAudioDownloadFilename(
        titleDraft.trim() || initialTitle,
        'audio/wav'
      );
      triggerBlobDownload(recordedVoiceBlob, filename);
      return;
    }

    if (countInt16Samples(recordedPcmChunksRef.current) > 0) {
      const wavBlob = encodeInt16ChunksToWavBlob(
        recordedPcmChunksRef.current,
        recordedSampleRateRef.current
      );
      setRecordedVoiceBlob(wavBlob);
      const filename = buildAudioDownloadFilename(
        titleDraft.trim() || initialTitle,
        'audio/wav'
      );
      triggerBlobDownload(wavBlob, filename);
      return;
    }

    if (
      linkedRecording &&
      preloadedRecordingRef.current?.id === linkedRecording.id
    ) {
      triggerBlobDownload(
        preloadedRecordingRef.current.blob,
        preloadedRecordingRef.current.filename
      );
      return;
    }

    if (!linkedRecording) {
      setVoiceDownloadError(
        'Original recorded voice audio is unavailable for this script. Start a voice session or upload an audio file to download audio.'
      );
      return;
    }

    setIsDownloadingVoice(true);
    try {
      const stored = await getRecordingWithBlob(linkedRecording.id);
      if (!stored?.blob || stored.blob.size === 0) {
        throw new Error('Recorded audio file is unavailable in local storage.');
      }

      const resolvedMime = resolveAudioMimeType(
        linkedRecording.mimeType || stored.blob.type,
        linkedRecording.originalFilename
      );
      const audioBlob =
        stored.blob.type === resolvedMime
          ? stored.blob
          : new Blob([stored.blob], { type: resolvedMime });
      const filename = buildAudioDownloadFilename(
        linkedRecording.title || titleDraft.trim() || initialTitle,
        resolvedMime,
        linkedRecording.originalFilename
      );

      preloadedRecordingRef.current = {
        id: linkedRecording.id,
        blob: audioBlob,
        filename,
      };

      const objectUrl = triggerBlobDownload(audioBlob, filename);
      setDownloadFallback({ url: objectUrl, filename });
    } catch (err: unknown) {
      setVoiceDownloadError(
        err instanceof Error
          ? err.message
          : 'Unable to download recorded voice audio.'
      );
    } finally {
      setIsDownloadingVoice(false);
    }
  };

  const isStreamingVoice =
    status === 'connecting' ||
    status === 'listening' ||
    status === 'reconnecting';
  const isSessionActive = isStreamingVoice || status === 'paused';

  const activeEditorText =
    textTab === 'original'
      ? originalText
      : textTab === 'corrected'
        ? finalText
        : formattedText || finalText;
  const liveWordCount = countEditorWords(
    formattedText || finalText || originalText
  );
  const liveParagraphCount = countEditorParagraphs(
    formattedText || finalText || originalText
  );
  const liveDetectedLanguage = detectEditorLanguage(
    formattedText || finalText || originalText,
    detectedLanguage
  );
  const canFormatOrProofread = Boolean(
    (formattedText || finalText || originalText).trim()
  );

  const pendingCount = correctionsList.filter(
    (c) => c.status === 'pending'
  ).length;
  const acceptedCount = correctionsList.filter(
    (c) => c.status === 'accepted'
  ).length;

  const alignClass =
    textAlign === 'center'
      ? 'text-center'
      : textAlign === 'right'
        ? 'text-right'
        : 'text-left';

  return (
    <div className="space-y-5">
      {/* Top Mode & Voice Typing Bar (Collapsible & Optional) */}
      {voiceTypingEnabled ? (
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <div
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors ${
                  status === 'listening'
                    ? 'bg-rose-600 text-white'
                    : status === 'reconnecting'
                      ? 'bg-amber-600 text-white'
                      : 'bg-indigo-600 text-white'
                }`}
              >
                {status === 'connecting' || status === 'reconnecting' ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <Mic className="h-5 w-5" />
                )}
              </div>
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {status === 'idle' && <span>Voice Typing Ready</span>}
                  {status === 'connecting' && (
                    <span>Connecting Voice Stream...</span>
                  )}
                  {status === 'listening' && (
                    <>
                      <span className="h-2 w-2 rounded-full bg-rose-500 animate-pulse" />
                      <span>Listening &amp; Typing Live</span>
                    </>
                  )}
                  {status === 'paused' && (
                    <span>Voice Typing Paused — Edit Text Freely</span>
                  )}
                  {status === 'reconnecting' && (
                    <>
                      <RefreshCw className="h-3.5 w-3.5 animate-spin text-amber-500" />
                      <span>Reconnecting Stream...</span>
                    </>
                  )}
                  {status === 'error' && (
                    <span>
                      {errorCategory === 'network'
                        ? 'Network Connection Error'
                        : errorCategory === 'microphone'
                          ? 'Microphone Access Unavailable'
                          : errorCategory === 'ai'
                            ? 'Transcription Service Unavailable'
                            : 'Dictation Interrupted'}
                    </span>
                  )}
                </div>
                <p className="font-mono-tabular mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Session {formatDuration(elapsedSeconds)} · {liveWordCount}{' '}
                  words · {liveDetectedLanguage}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!isSessionActive && (
                <button
                  type="button"
                  onClick={handleStart}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
                >
                  <Mic className="h-4 w-4" />
                  {activeEditorText.trim()
                    ? 'Start Voice Typing'
                    : 'Start Voice Typing'}
                </button>
              )}

              {(status === 'listening' || status === 'reconnecting') && (
                <button
                  type="button"
                  onClick={handlePause}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 whitespace-nowrap shrink-0"
                >
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </button>
              )}

              {status === 'paused' && (
                <button
                  type="button"
                  onClick={handleResume}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0"
                >
                  <Play className="h-3.5 w-3.5" />
                  Resume
                </button>
              )}

              {isSessionActive && (
                <button
                  type="button"
                  onClick={handleStop}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-700 whitespace-nowrap shrink-0"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleVoiceTyping}
                title="Disable Voice Typing and switch to keyboard-only mode"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <MicOff className="h-3.5 w-3.5" />
                Disable Voice
              </button>
            </div>
          </div>

          {/* Settings Strip + Live Waveform */}
          <div className="mt-4 grid grid-cols-1 items-center gap-4 border-t border-slate-100 pt-4 dark:border-slate-800 lg:grid-cols-12">
            {!projectId && !isSessionActive ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:col-span-7">
                <input
                  type="text"
                  value={titleDraft}
                  onChange={(e) => {
                    const nextTitle = e.target.value;
                    titleDraftRef.current = nextTitle;
                    setTitleDraft(nextTitle);
                    if (
                      activeProjIdRef.current ||
                      (formattedTextRef.current || finalTextRef.current).trim()
                    ) {
                      markEditorDirty();
                    }
                  }}
                  placeholder="Script title (optional)"
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100 dark:focus:bg-slate-900"
                />
                <select
                  value={languageMode}
                  onChange={(e) => {
                    const nextLang = e.target.value as LanguageMode;
                    languageModeRef.current = nextLang;
                    setLanguageMode(nextLang);
                    if (
                      activeProjIdRef.current ||
                      (formattedTextRef.current || finalTextRef.current).trim()
                    ) {
                      markEditorDirty();
                    }
                  }}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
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
                    if (
                      activeProjIdRef.current ||
                      (formattedTextRef.current || finalTextRef.current).trim()
                    ) {
                      markEditorDirty();
                    }
                  }}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  {PLATFORM_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="text-xs text-slate-500 dark:text-slate-400 lg:col-span-7">
                Speak naturally or type manually below. Recognized speech appends
                directly into the editor without erasing your text.
              </div>
            )}

            <div className="lg:col-span-5">
              <canvas
                ref={canvasRef}
                width={520}
                height={44}
                className="h-11 w-full rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950"
              />
            </div>
          </div>

          {draftRecoveredMsg && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
              <span>{draftRecoveredMsg}</span>
              <button
                type="button"
                onClick={() => setDraftRecoveredMsg(null)}
                className="rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40 whitespace-nowrap shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {(quotaNotice || pendingAudioSeconds > 0) && (
            <div
              role="status"
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <div className="space-y-1">
                <p className="font-medium">
                  {quotaNotice ||
                    `${pendingAudioSeconds}s of recorded speech is buffered and ready to transcribe.`}
                </p>
                {pendingAudioSeconds > 0 && (
                  <p className="text-[11px] opacity-90">
                    Buffered audio preserved: {pendingAudioSeconds}s
                    {quotaCountdownSeconds > 0
                      ? ` · Next automatic retry in ${quotaCountdownSeconds}s`
                      : quotaRetriesExhausted
                        ? ' · Auto-retry paused to protect quota'
                        : ''}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {pendingAudioSeconds > 0 && (
                  <button
                    type="button"
                    disabled={isFlushingPendingAudio}
                    onClick={() =>
                      void processHttpAudioQueue({
                        manualOverride: true,
                        allowImmediateIfReady: true,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50 whitespace-nowrap"
                  >
                    {isFlushingPendingAudio ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    {isFlushingPendingAudio
                      ? 'Transcribing...'
                      : 'Transcribe Buffered Audio'}
                  </button>
                )}
                {quotaNotice && (
                  <button
                    type="button"
                    onClick={() => setQuotaNotice(null)}
                    className="rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40 whitespace-nowrap shrink-0"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>
          )}

          {formatSuccessMsg && (
            <div
              role="status"
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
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
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <span>{errorMsg}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setErrorMsg(null)}
                  className="rounded px-2 py-0.5 text-[11px] font-medium hover:bg-rose-100 dark:hover:bg-rose-900/40"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
                <Keyboard className="h-5 w-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Manual Typing Active
                </p>
                <p className="font-mono-tabular text-xs text-slate-500 dark:text-slate-400">
                  {liveWordCount} words · {liveParagraphCount} paragraphs ·{' '}
                  {liveDetectedLanguage}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleToggleVoiceTyping}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
            >
              <Mic className="h-4 w-4" />
              Enable Voice Typing
            </button>
          </div>

          {!projectId && (
            <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 dark:border-slate-800 sm:grid-cols-3">
              <input
                type="text"
                value={titleDraft}
                onChange={(e) => {
                  const nextTitle = e.target.value;
                  titleDraftRef.current = nextTitle;
                  setTitleDraft(nextTitle);
                  if (
                    activeProjIdRef.current ||
                    (formattedTextRef.current || finalTextRef.current).trim()
                  ) {
                    markEditorDirty();
                  }
                }}
                placeholder="Script title (optional)"
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100 dark:focus:bg-slate-900"
              />
              <select
                value={languageMode}
                onChange={(e) => {
                  const nextLang = e.target.value as LanguageMode;
                  languageModeRef.current = nextLang;
                  setLanguageMode(nextLang);
                  if (
                    activeProjIdRef.current ||
                    (formattedTextRef.current || finalTextRef.current).trim()
                  ) {
                    markEditorDirty();
                  }
                }}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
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
                  if (
                    activeProjIdRef.current ||
                    (formattedTextRef.current || finalTextRef.current).trim()
                  ) {
                    markEditorDirty();
                  }
                }}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {PLATFORM_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {draftRecoveredMsg && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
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
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs font-medium text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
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

          {(quotaNotice || pendingAudioSeconds > 0) && (
            <div
              role="status"
              className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <span>
                {quotaNotice ||
                  `${pendingAudioSeconds}s of recorded speech is safely buffered and ready to transcribe.`}
              </span>
              {pendingAudioSeconds > 0 && (
                <button
                  type="button"
                  disabled={isFlushingPendingAudio}
                  onClick={() =>
                    void processHttpAudioQueue({
                      manualOverride: true,
                      allowImmediateIfReady: true,
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50 whitespace-nowrap"
                >
                  {isFlushingPendingAudio ? 'Transcribing...' : 'Transcribe Buffered Audio'}
                </button>
              )}
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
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
      )}

      {/* Main Split: Unified Script Editor (Left) + Sentence-by-Sentence Proofreading (Right) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Always-Ready Manual + Voice Script Editor */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setTextTab('formatted')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  textTab === 'formatted'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                }`}
              >
                Formatted Script {isStreamingVoice ? '(Live)' : ''}
              </button>
              <button
                type="button"
                onClick={() => setTextTab('corrected')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  textTab === 'corrected'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                }`}
              >
                Corrected Text
              </button>
              <button
                type="button"
                onClick={() => setTextTab('original')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  textTab === 'original'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                }`}
              >
                Original Transcript
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* Clearly visible Voice Typing toggle right inside the editor header */}
              <button
                type="button"
                onClick={handleToggleVoiceTyping}
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  voiceTypingEnabled
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                {voiceTypingEnabled ? (
                  <Mic className="h-3.5 w-3.5" />
                ) : (
                  <MicOff className="h-3.5 w-3.5" />
                )}
                Voice Typing: {voiceTypingEnabled ? 'On' : 'Off'}
              </button>

              {/* Text Alignment Controls */}
              {textTab !== 'original' && (
                <div className="flex items-center rounded-lg border border-slate-200 p-0.5 dark:border-slate-700">
                  <button
                    type="button"
                    onClick={() => setTextAlign('left')}
                    title="Align Left"
                    aria-label="Align Left"
                    className={`rounded p-1 ${
                      textAlign === 'left'
                        ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                        : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                    }`}
                  >
                    <AlignLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setTextAlign('center')}
                    title="Align Center"
                    aria-label="Align Center"
                    className={`rounded p-1 ${
                      textAlign === 'center'
                        ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                        : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                    }`}
                  >
                    <AlignCenter className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setTextAlign('right')}
                    title="Align Right"
                    aria-label="Align Right"
                    className={`rounded p-1 ${
                      textAlign === 'right'
                        ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                        : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                    }`}
                  >
                    <AlignRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {textTab !== 'original' && (
                <>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setAutoManglishEnabled((prev) => !prev)}
                    title="Automatically convert Manglish words (Malayalam typed in English letters) to Malayalam script while keeping English words"
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      autoManglishEnabled && languageMode !== 'en'
                        ? 'border-emerald-200 bg-emerald-50/70 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Languages className="h-3.5 w-3.5" />
                    Auto Manglish:{' '}
                    {autoManglishEnabled && languageMode !== 'en' ? 'On' : 'Off'}
                  </button>

                  {canFormatOrProofread && (
                    <button
                      type="button"
                      disabled={isTransliterating}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() =>
                        void runManglishConversion({
                          force: true,
                          tab: textTab === 'corrected' ? 'corrected' : 'formatted',
                        })
                      }
                      title="Convert Manglish words in the editor to Malayalam"
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                    >
                      {isTransliterating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Languages className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      )}
                      Manglish → മലയാളം
                    </button>
                  )}

                  {undoManglishSnapshot &&
                    undoManglishSnapshot.tab ===
                      (textTab === 'corrected' ? 'corrected' : 'formatted') && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleUndoManglish}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200 whitespace-nowrap"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Undo Manglish
                      </button>
                    )}
                </>
              )}

              {!isStreamingVoice && canFormatOrProofread && (
                <button
                  type="button"
                  disabled={isFormatting}
                  onClick={handleRunFormatScript}
                  className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300 whitespace-nowrap"
                >
                  {isFormatting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FileText className="h-3.5 w-3.5" />
                  )}
                  {isFormatting ? 'Formatting...' : 'Format Script'}
                </button>
              )}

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

              {textTab !== 'original' && (
                <button
                  type="button"
                  disabled={
                    saveStatus === 'saving' ||
                    (!canFormatOrProofread && !activeProjId)
                  }
                  onClick={handleSaveManualEdit}
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40 whitespace-nowrap"
                >
                  {saveStatus === 'saving' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  {saveStatus === 'saving' ? 'Saving...' : 'Save'}
                </button>
              )}

              {/* Download Audio appears ONLY when actual recorded/uploaded voice audio exists */}
              {hasVoiceAudio && !isStreamingVoice && (
                <button
                  type="button"
                  disabled={isDownloadingVoice}
                  onClick={handleDownloadVoice}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {isDownloadingVoice ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  {isDownloadingVoice ? 'Preparing...' : 'Download Audio'}
                </button>
              )}

              <button
                type="button"
                disabled={!originalText && !finalText && !formattedText}
                onClick={() =>
                  handleCopy(
                    textTab === 'original'
                      ? originalText
                      : textTab === 'corrected'
                        ? finalText
                        : formattedText || finalText
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <Copy className="h-3.5 w-3.5" />
                {copiedNotice ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          {voiceDownloadError && (
            <div
              role="alert"
              className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <span>{voiceDownloadError}</span>
              <button
                type="button"
                onClick={() => setVoiceDownloadError(null)}
                className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-rose-100 dark:hover:bg-rose-900/40"
              >
                Dismiss
              </button>
            </div>
          )}

          {downloadFallback && (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
              <span>Voice audio ready:</span>
              <a
                href={downloadFallback.url}
                download={downloadFallback.filename}
                onClick={() =>
                  window.setTimeout(() => setDownloadFallback(null), 1500)
                }
                className="inline-flex items-center gap-1 font-semibold underline hover:text-indigo-700 dark:hover:text-indigo-100"
              >
                <Download className="h-3.5 w-3.5" />
                Save {downloadFallback.filename}
              </a>
            </div>
          )}

          {textTab === 'formatted' && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span>
                Style:{' '}
                <strong className="text-slate-700 dark:text-slate-200">
                  {FORMAT_TYPE_LABELS[scriptFormatType] || 'Paragraph Narration'}
                </strong>
              </span>
              <span>
                Type directly with keyboard anytime (even during voice dictation)
                · Auto-saved
              </span>
            </div>
          )}

          {textTab === 'formatted' ? (
            <>
              <textarea
                ref={editorTextareaRef}
                rows={15}
                value={formattedText}
                onFocus={() => {
                  isTextareaFocusedRef.current = true;
                }}
                onBlur={() => {
                  isTextareaFocusedRef.current = false;
                  if (editRevisionRef.current > savedRevisionRef.current) {
                    flushPendingSaveSync(false);
                    void saveManualDraftToDb({ notice: 'auto', refresh: false });
                  }
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  formattedTextRef.current = next;
                  finalTextRef.current = next;
                  setFormattedText(next);
                  setFinalText(next);
                  setWordCount(countEditorWords(next));
                  setDetectedLanguage(
                    detectEditorLanguage(next, languageModeRef.current)
                  );
                  if (
                    undoManglishSnapshot &&
                    undoManglishSnapshot.tab === 'formatted' &&
                    next !== undoManglishSnapshot.converted &&
                    !next.startsWith(undoManglishSnapshot.converted)
                  ) {
                    setUndoManglishSnapshot(null);
                  }
                  markEditorDirty();
                  scheduleAutoManglish(next, 'formatted');
                }}
                placeholder={
                  isStreamingVoice
                    ? 'Listening... speak naturally or continue typing directly here.'
                    : 'Type your script here in Malayalam, English, or mixed Malayalam-English — or enable Voice Typing anytime...'
                }
                className={`malayalam-prose mt-3 min-h-[340px] sm:min-h-[380px] w-full resize-y rounded-lg border p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100 dark:focus:bg-slate-950 ${
                  isStreamingVoice
                    ? 'border-indigo-300 bg-slate-50/70 dark:border-indigo-900'
                    : 'border-slate-200 bg-slate-50/80 dark:border-slate-700'
                } ${alignClass}`}
              />
              {isStreamingVoice && (
                <div
                  ref={liveScrollRef}
                  className="mt-2 flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200"
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-rose-500 animate-pulse" />
                  <span className="malayalam-prose flex-1">
                    {interimText ||
                      'Voice stream active — recognized speech inserts automatically while you type.'}
                  </span>
                </div>
              )}
            </>
          ) : textTab === 'corrected' ? (
            <>
              <textarea
                ref={correctedTextareaRef}
                rows={15}
                value={finalText}
                onFocus={() => {
                  isTextareaFocusedRef.current = true;
                }}
                onBlur={() => {
                  isTextareaFocusedRef.current = false;
                  if (editRevisionRef.current > savedRevisionRef.current) {
                    flushPendingSaveSync(false);
                    void saveManualDraftToDb({ notice: 'auto', refresh: false });
                  }
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  finalTextRef.current = next;
                  setFinalText(next);
                  setWordCount(countEditorWords(next));
                  setDetectedLanguage(
                    detectEditorLanguage(next, languageModeRef.current)
                  );
                  if (
                    undoManglishSnapshot &&
                    undoManglishSnapshot.tab === 'corrected' &&
                    next !== undoManglishSnapshot.converted &&
                    !next.startsWith(undoManglishSnapshot.converted)
                  ) {
                    setUndoManglishSnapshot(null);
                  }
                  markEditorDirty();
                  scheduleAutoManglish(next, 'corrected');
                }}
                placeholder="Type or edit corrected script text here..."
                className={`malayalam-prose mt-4 min-h-[340px] sm:min-h-[380px] w-full resize-y rounded-lg border p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 caret-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:caret-slate-100 dark:focus:bg-slate-950 ${
                  isStreamingVoice
                    ? 'border-indigo-300 bg-slate-50/70 dark:border-indigo-900'
                    : 'border-slate-200 bg-slate-50/80 dark:border-slate-700'
                } ${alignClass}`}
              />
              {isStreamingVoice && interimText && (
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-rose-500 animate-pulse" />
                  <span className="malayalam-prose flex-1">{interimText}</span>
                </div>
              )}
            </>
          ) : (
            <div className="mt-4">
              <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">
                Verbatim spoken transcript preserved separately without manual
                edits.
              </p>
              <div
                className={`malayalam-prose min-h-[320px] max-h-[500px] overflow-y-auto whitespace-pre-wrap rounded-lg bg-slate-50/70 p-4 text-[15px] text-slate-800 dark:bg-slate-950/60 dark:text-slate-200 ${alignClass}`}
              >
                {originalText || 'No original speech recorded yet.'}
              </div>
            </div>
          )}
        </div>

        {/* Right: Automatic Sentence-by-Sentence Proofreading */}
        <div className="space-y-3 lg:col-span-5">
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Live Spelling &amp; Grammar Review
                </h3>
                <p className="font-mono-tabular text-[11px] text-slate-500 dark:text-slate-400">
                  {acceptedCount} accepted · {pendingCount} pending
                </p>
              </div>
              <button
                type="button"
                disabled={
                  !canFormatOrProofread || isStreamingVoice || isProofreading
                }
                onClick={handleRunManualProofread}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {isProofreading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                )}
                Proofread Spelling &amp; Grammar
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-3 dark:border-slate-800">
              <button
                type="button"
                disabled={correctionsList.length === 0 || busyCorrectionId !== null}
                onClick={() => handleBulkAction('accept_all')}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                Accept All
              </button>
              <button
                type="button"
                disabled={correctionsList.length === 0 || busyCorrectionId !== null}
                onClick={() => handleBulkAction('reject_all')}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <XCircle className="h-3.5 w-3.5" />
                Reject All
              </button>
              <button
                type="button"
                disabled={!activeProjId || !originalText || busyCorrectionId !== null}
                onClick={() => setConfirmRestoreOpen(true)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restore Original
              </button>
            </div>

            {confirmRestoreOpen && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100">
                <p className="font-medium">
                  Reset Final Script back to the preserved Original Transcript?
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleBulkAction('restore_original')}
                    className="rounded-md bg-amber-700 px-2.5 py-1 font-medium text-white"
                  >
                    Confirm Restore
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRestoreOpen(false)}
                    className="rounded-md border border-amber-400 px-2.5 py-1 font-medium"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="max-h-[460px] space-y-2.5 overflow-y-auto pr-0.5">
            {correctionsList.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                Suggestions for Malayalam spelling, English spelling, grammar,
                and punctuation appear here automatically as each spoken
                sentence is finalized.
              </div>
            ) : (
              correctionsList.map((c) => (
                <div
                  key={c.id}
                  className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      {CATEGORY_LABELS[c.category] || c.category}
                    </span>
                    <span
                      className={`font-medium ${
                        c.status === 'accepted'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : c.status === 'rejected'
                            ? 'text-slate-400'
                            : c.isUncertain
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-indigo-600 dark:text-indigo-400'
                      }`}
                    >
                      {c.isUncertain && c.status === 'pending'
                        ? 'Uncertain Malayalam'
                        : c.status.charAt(0).toUpperCase() + c.status.slice(1)}
                    </span>
                  </div>

                  {c.isUncertain ? (
                    <div className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                      <div>
                        <p className="malayalam-prose font-semibold">
                          &ldquo;{c.originalSnippet}&rdquo;
                        </p>
                        <p className="mt-0.5">{c.reason}</p>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2 space-y-1 text-xs">
                      <div className="malayalam-prose rounded bg-rose-50/70 px-2 py-1 text-rose-800 line-through dark:bg-rose-950/30 dark:text-rose-300">
                        {c.originalSnippet}
                      </div>
                      <div className="malayalam-prose rounded bg-emerald-50/80 px-2 py-1 font-medium text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
                        {c.suggestedSnippet}
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {c.reason}
                      </p>
                    </div>
                  )}

                  <div className="mt-2.5 flex items-center gap-2">
                    {!c.isUncertain && (
                      <button
                        type="button"
                        disabled={busyCorrectionId === c.id}
                        onClick={() => handleSingleDecision(c.id, 'accepted')}
                        className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium ${
                          c.status === 'accepted'
                            ? 'bg-emerald-600 text-white'
                            : 'border border-slate-200 text-slate-700 hover:bg-emerald-50 dark:border-slate-700 dark:text-slate-200'
                        }`}
                      >
                        <Check className="h-3 w-3" />
                        Accept
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyCorrectionId === c.id}
                      onClick={() => handleSingleDecision(c.id, 'rejected')}
                      className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium ${
                        c.status === 'rejected'
                          ? 'bg-slate-700 text-white'
                          : 'border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200'
                      }`}
                    >
                      <X className="h-3 w-3" />
                      {c.isUncertain ? 'Dismiss' : 'Reject'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
