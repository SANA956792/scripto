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
import { useAuth } from '../contexts/AuthContext';
import { auth } from '../lib/firebase';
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
import { parseJsonResponse } from '../utils/httpResponse';
import {
  buildScriptDraftKey,
  readLocalScriptDraft,
  removeLocalScriptDraft,
  writeLocalScriptDraft,
} from '../utils/scriptDraftStorage';
import { appendLiveParagraphChunk } from '../utils/scriptFormatter';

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
  | 'auth'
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
  const { apiFetch, signInWithGoogle, user } = useAuth();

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
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCategory, setErrorCategory] =
    useState<DictationErrorCategory | null>(null);

  // Refs for audio callbacks, serialized auto-save & reconnection (avoid stale closures)
  const wsRef = useRef<WebSocket | null>(null);
  const wsAuthenticatedRef = useRef(false);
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
      const key = buildScriptDraftKey('studio', user?.uid, targetProj);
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
    [user?.uid]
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
    const draftKey = buildScriptDraftKey('studio', user?.uid, nextProjId);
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
        'Recovered unsaved script changes from your previous session and syncing to database...'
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
    user?.uid,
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

  const openWebSocketSession = useCallback(
    async (forceRefreshToken = false): Promise<void> => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setErrorCategory('network');
        throw new Error(
          'You are offline. Connect to the internet to start live voice dictation.'
        );
      }

      const currentUser = auth.currentUser;
      if (!currentUser) {
        setErrorCategory('auth');
        throw new Error('Authentication required. Please sign in to start live dictation.');
      }

      let token: string;
      try {
        token = await currentUser.getIdToken(forceRefreshToken);
      } catch {
        setErrorCategory(
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'network'
            : 'auth'
        );
        throw new Error(
          'Unable to verify your sign-in session. Check your internet connection or sign in again.'
        );
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/dictation`;

      return new Promise<void>((resolve, reject) => {
        wsAuthenticatedRef.current = false;
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        let settled = false;
        let retryingFreshToken = false;

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: 'auth',
              token,
              projectId: activeProjIdRef.current || undefined,
              title: titleDraft.trim() || undefined,
              languageMode,
              platformFormat,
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
            const projId = msg.projectId as string;
            if (projId && projId !== activeProjIdRef.current) {
              removeLocalScriptDraft(
                buildScriptDraftKey('studio', user?.uid, null)
              );
            }
            setActiveProjId(projId);
            activeProjIdRef.current = projId;
            lastSyncedProjectIdRef.current = projId;

            const t = msg.transcript as TranscriptItem | undefined;
            if (t) {
              setActiveTranscriptId(t.id);
              activeTranscriptIdRef.current = t.id;
              const serverOrig = t.originalText || '';
              const serverFinal = t.finalText || '';
              const serverFormatted = t.formattedText || t.finalText || '';

              // Preserve locally typed text if user already had unsaved edits before WS ready
              if (
                editRevisionRef.current > savedRevisionRef.current ||
                (!serverFormatted && formattedTextRef.current.trim())
              ) {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    JSON.stringify({
                      type: 'sync_text',
                      finalText: finalTextRef.current || formattedTextRef.current,
                      formattedText:
                        formattedTextRef.current || finalTextRef.current,
                    })
                  );
                }
                wsSyncedRevisionRef.current = editRevisionRef.current;
              } else {
                originalTextRef.current = serverOrig;
                finalTextRef.current = serverFinal;
                formattedTextRef.current = serverFormatted;
                setOriginalText(serverOrig);
                setFinalText(serverFinal);
                setFormattedText(serverFormatted);
                setScriptFormatType(t.scriptFormatType || 'narration');
                setDetectedLanguage(t.detectedLanguage || languageModeRef.current);
                setWordCount(t.wordCount || 0);
              }
            }

            if (Array.isArray(msg.corrections)) {
              setCorrectionsList(msg.corrections as CorrectionItem[]);
            }

            if (!projectId && onProjectCreated) {
              onProjectCreated(projId);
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
              // Merge finalized voice chunk cleanly onto user's newer manual keystrokes without overwriting them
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
              setWordCount(countEditorWords(mergedFormatted));
              setDetectedLanguage(
                detectEditorLanguage(mergedFormatted, languageModeRef.current)
              );
              editRevisionRef.current += 1;
              wsSyncedRevisionRef.current = editRevisionRef.current;
              persistLocalDraft(true, activeProjIdRef.current);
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
              // Apply server snapshot safely (never overwrite non-empty editor text with an empty string)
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
            }
          } else if (msg.type === 'formatted_update') {
            // Never clobber newer manual keystrokes or non-empty text with empty payload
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
            }
            if (
              typeof msg.scriptFormatType === 'string' &&
              editRevisionRef.current <= wsSyncedRevisionRef.current
            ) {
              setScriptFormatType(msg.scriptFormatType as ScriptFormatType);
            }
          } else if (msg.type === 'corrections') {
            const incoming = msg.corrections as CorrectionItem[];
            if (Array.isArray(incoming) && incoming.length > 0) {
              setCorrectionsList((prev) => {
                const seen = new Set(prev.map((c) => c.id));
                const merged = [...prev];
                for (const item of incoming) {
                  if (!seen.has(item.id)) merged.push(item);
                }
                return merged;
              });
            }
          } else if (msg.type === 'ai_notice') {
            if (typeof msg.message === 'string' && msg.message.trim()) {
              setQuotaNotice(msg.message);
            }
          } else if (msg.type === 'upstream_error' || msg.type === 'upstream_closed') {
            wsAuthenticatedRef.current = false;
            if (shouldKeepAliveRef.current && !isPausedRef.current) {
              ws.close();
            }
          } else if (msg.type === 'error') {
            wsAuthenticatedRef.current = false;
            const errCode = typeof msg.code === 'string' ? msg.code : '';
            const message =
              (msg.message as string) || 'Live transcription error occurred.';

            // If cached token expired, force-refresh Firebase ID token once and retry seamlessly
            if (errCode === 'AUTH_EXPIRED' && !forceRefreshToken && !settled) {
              retryingFreshToken = true;
              settled = true;
              try {
                ws.close();
              } catch {
                // Ignore
              }
              openWebSocketSession(true).then(resolve, reject);
              return;
            }

            const category: DictationErrorCategory =
              errCode === 'AUTH_REQUIRED' || errCode === 'AUTH_EXPIRED'
                ? 'auth'
                : errCode === 'AI_UNCONFIGURED' || errCode === 'UPSTREAM_CONNECT_FAILED'
                  ? 'ai'
                  : errCode === 'NETWORK_ERROR'
                    ? 'network'
                    : 'stream';

            if (category === 'auth') {
              shouldKeepAliveRef.current = false;
            }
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
          if (retryingFreshToken) return;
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

        ws.onclose = (ev) => {
          wsAuthenticatedRef.current = false;
          if (wsRef.current === ws) {
            wsRef.current = null;
          }
          if (retryingFreshToken) return;

          if (!settled) {
            settled = true;
            if (ev.code === 4001) {
              shouldKeepAliveRef.current = false;
              setErrorCategory('auth');
              reject(
                new Error(
                  'Authentication required. Please sign in to start live dictation.'
                )
              );
            } else {
              setErrorCategory('network');
              reject(
                new Error(
                  'Live dictation connection closed before starting. Please try again.'
                )
              );
            }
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
    },
    [
      languageMode,
      onProjectCreated,
      persistLocalDraft,
      platformFormat,
      projectId,
      titleDraft,
      user?.uid,
    ]
  );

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
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const channelData = event.inputBuffer.getChannelData(0);
      // Capture exact spoken PCM frames directly on the active audio pipeline
      recordedPcmChunksRef.current.push(float32ToInt16(channelData));
      const base64Pcm = encodeFloat32ToPcm16Base64(
        channelData,
        audioCtx.sampleRate
      );
      ws.send(JSON.stringify({ type: 'audio', audio: base64Pcm }));
    };

    requestAnimationFrame(drawWaveform);
  }, [drawWaveform]);

  const saveManualDraftToDb = useCallback(
    async (options?: {
      notice?: 'saved' | 'auto';
      refresh?: boolean;
      keepalive?: boolean;
    }): Promise<string | null> => {
      // Serialize concurrent saves so two keystrokes never create duplicate script rows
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
            const res = await apiFetch('/api/manual-script', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              keepalive: Boolean(options?.keepalive),
              body: JSON.stringify({
                projectId: snapshotProjId || undefined,
                title: snapshotTitle.trim() || undefined,
                languageMode: snapshotLang,
                platformFormat: snapshotPlatform,
                text: snapshotFinal || snapshotFormatted,
                formattedText: snapshotFormatted || snapshotFinal,
              }),
            });
            const data = await parseJsonResponse<{
              projectId: string;
              transcript?: { id?: string };
            }>(res, 'Failed to save script text.');

            savedProjId = data.projectId as string;
            if (savedProjId && savedProjId !== snapshotProjId) {
              removeLocalScriptDraft(
                buildScriptDraftKey('studio', user?.uid, null)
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
            const res = await apiFetch(`/api/transcripts/${snapshotTranscriptId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              keepalive: Boolean(options?.keepalive),
              body: JSON.stringify(payload),
            });
            await parseJsonResponse(res, 'Failed to save edits.');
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
    [
      apiFetch,
      onProjectCreated,
      onRefresh,
      persistLocalDraft,
      projectId,
      user?.uid,
    ]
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
        auth.currentUser &&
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
    setQuotaNotice(null);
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
      await openWebSocketSession();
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
          if (lower.includes('auth') || lower.includes('sign in')) return 'auth';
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
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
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
        await openWebSocketSession();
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
    wsAuthenticatedRef.current = false;
    isPausedRef.current = false;
    setErrorCategory(null);
    setInterimText('');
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

    // Persist original voice WAV to server storage in background
    if (
      wavBlob &&
      activeProjIdRef.current &&
      wavBlob.size <= 100 * 1024 * 1024
    ) {
      try {
        const cleanTitle =
          titleDraft.trim() || initialTitle || 'Live Voice Dictation';
        const wavFilename = buildAudioDownloadFilename(cleanTitle, 'audio/wav');
        const formData = new FormData();
        formData.append('audio', wavBlob, wavFilename);
        formData.append('sourceType', 'microphone');
        formData.append('projectId', activeProjIdRef.current);
        formData.append('title', cleanTitle);
        formData.append('durationSeconds', String(elapsedSecondsRef.current));
        await apiFetch('/api/recordings', {
          method: 'POST',
          body: formData,
        });
      } catch (uploadErr) {
        console.warn('Unable to save voice backup to server:', uploadErr);
      }
    }

    await onRefresh();
  }, [apiFetch, initialTitle, onRefresh, stopAudioPipeline, stopTimers, titleDraft]);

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
        (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)
      ) {
        setErrorMsg(null);
        setErrorCategory(null);
        reconnectAttemptsRef.current = 0;
        updateStatus('reconnecting');
        openWebSocketSession().catch((err) => {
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
  }, [openWebSocketSession]);

  // Clean teardown on unmount (flushes any unsaved edits safely)
  useEffect(() => {
    return () => {
      flushPendingSaveSync(true);
      if (wsSyncDebounceRef.current) {
        window.clearTimeout(wsSyncDebounceRef.current);
      }
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
      }
      shouldKeepAliveRef.current = false;
      wsAuthenticatedRef.current = false;
      stopTimers();
      stopAudioPipeline();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      for (const url of downloadUrlsToRevokeRef.current) {
        URL.revokeObjectURL(url);
      }
      downloadUrlsToRevokeRef.current = [];
    };
  }, [flushPendingSaveSync, stopAudioPipeline, stopTimers]);

  // Proofreading & editing actions
  const handleRunManualProofread = async () => {
    let targetProjId = activeProjIdRef.current;
    if (editRevisionRef.current > savedRevisionRef.current || !targetProjId) {
      targetProjId = await saveManualDraftToDb({ refresh: false });
    }
    if (!targetProjId) return;

    setIsProofreading(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/projects/${targetProjId}/proofread`, {
        method: 'POST',
      });
      const data = await parseJsonResponse<{
        corrections?: CorrectionItem[];
        transcript?: TranscriptItem;
      }>(res, 'Proofreading failed.');
      setCorrectionsList(data.corrections || []);
      if (data.transcript) {
        finalTextRef.current = data.transcript.finalText;
        setFinalText(data.transcript.finalText);
        if (typeof data.transcript.formattedText === 'string') {
          formattedTextRef.current = data.transcript.formattedText;
          setFormattedText(data.transcript.formattedText);
        }
        if (data.transcript.scriptFormatType) {
          setScriptFormatType(data.transcript.scriptFormatType);
        }
        editRevisionRef.current += 1;
        savedRevisionRef.current = editRevisionRef.current;
        persistLocalDraft(false, targetProjId);
        setSaveStatus('saved');
      }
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
    if (editRevisionRef.current > savedRevisionRef.current || !targetProjId) {
      targetProjId = await saveManualDraftToDb({ refresh: false });
    }
    if (!targetProjId) return;

    setIsFormatting(true);
    try {
      const res = await apiFetch(`/api/projects/${targetProjId}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: formattedTextRef.current || finalTextRef.current,
          title: titleDraftRef.current.trim() || undefined,
        }),
      });
      const data = await parseJsonResponse<{
        transcript?: TranscriptItem;
        detectedFormat?: string;
      }>(res, 'Script formatting failed.');
      if (data.transcript) {
        const nextFormatted =
          data.transcript.formattedText || data.transcript.finalText || '';
        const nextFinal = data.transcript.finalText || nextFormatted;
        formattedTextRef.current = nextFormatted;
        finalTextRef.current = nextFinal;
        setFormattedText(nextFormatted);
        setFinalText(nextFinal);
        setWordCount(countEditorWords(nextFormatted));
        if (data.transcript.scriptFormatType) {
          setScriptFormatType(data.transcript.scriptFormatType);
        }
      }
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
                FORMAT_TYPE_LABELS[data.detectedFormat as ScriptFormatType] ||
                data.detectedFormat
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
      const res = await apiFetch(`/api/corrections/${correctionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: decision }),
      });
      const data = await parseJsonResponse<{
        corrections?: CorrectionItem[];
        transcript?: TranscriptItem;
      }>(res, 'Unable to update correction.');
      if (Array.isArray(data.corrections)) {
        setCorrectionsList(data.corrections);
      }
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
      const res = await apiFetch(
        `/api/projects/${activeProjId}/corrections/bulk`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        }
      );
      const data = await parseJsonResponse<{
        corrections?: CorrectionItem[];
        transcript?: TranscriptItem;
      }>(res, 'Bulk action failed.');
      if (Array.isArray(data.corrections)) {
        setCorrectionsList(data.corrections);
      }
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

  // Preload server-saved audio in background so mobile & Safari downloads fire synchronously on tap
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
        const res = await apiFetch(
          `/api/recordings/${linkedRecording.id}/audio?download=1`
        );
        if (!res.ok || cancelled) return;
        const headerMime = (res.headers.get('content-type') || '').toLowerCase();
        if (
          headerMime.startsWith('text/') ||
          headerMime.includes('application/json')
        ) {
          return;
        }
        const arrayBuffer = await res.arrayBuffer();
        if (cancelled || arrayBuffer.byteLength === 0) return;
        const mime = resolveAudioMimeType(
          linkedRecording.mimeType || headerMime,
          linkedRecording.originalFilename
        );
        const filename = buildAudioDownloadFilename(
          linkedRecording.title || titleDraft.trim() || initialTitle,
          mime,
          linkedRecording.originalFilename
        );
        preloadedRecordingRef.current = {
          id: linkedRecording.id,
          blob: new Blob([arrayBuffer], { type: mime }),
          filename,
        };
      } catch {
        // Silent background preload; on-click handler will report real errors if clicked
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [apiFetch, initialTitle, linkedRecording, recordedVoiceBlob, titleDraft]);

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
      const res = await apiFetch(
        `/api/recordings/${linkedRecording.id}/audio?download=1`
      );
      const headerMime = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok) {
        let serverError = 'Unable to download recorded audio file.';
        if (headerMime.includes('application/json')) {
          const errJson = await res.json().catch(() => null);
          if (errJson?.error) serverError = errJson.error;
        }
        throw new Error(serverError);
      }

      if (
        headerMime.startsWith('text/') ||
        headerMime.includes('application/json')
      ) {
        throw new Error(
          'Original recorded voice audio is unavailable in playable audio format.'
        );
      }

      const arrayBuffer = await res.arrayBuffer();
      if (arrayBuffer.byteLength === 0) {
        throw new Error('Recorded audio file is empty.');
      }

      const resolvedMime = resolveAudioMimeType(
        linkedRecording.mimeType || headerMime,
        linkedRecording.originalFilename
      );
      const audioBlob = new Blob([arrayBuffer], { type: resolvedMime });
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
                      {errorCategory === 'auth'
                        ? 'Authentication Required'
                        : errorCategory === 'network'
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
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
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

          {quotaNotice && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
              <span>{quotaNotice}</span>
              <button
                type="button"
                onClick={() => setQuotaNotice(null)}
                className="rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40 whitespace-nowrap shrink-0"
              >
                Dismiss
              </button>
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
                {errorCategory === 'auth' && (
                  <button
                    type="button"
                    onClick={signInWithGoogle}
                    className="rounded-md bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 whitespace-nowrap shrink-0"
                  >
                    Sign In Again
                  </button>
                )}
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
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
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
                  markEditorDirty();
                }}
                placeholder={
                  isStreamingVoice
                    ? 'Listening... speak naturally or continue typing directly here.'
                    : 'Type your script here in Malayalam, English, or mixed Malayalam-English — or enable Voice Typing anytime...'
                }
                className={`malayalam-prose mt-3 min-h-[340px] sm:min-h-[380px] w-full resize-y rounded-lg border p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none dark:bg-slate-950/70 dark:text-slate-100 dark:placeholder:text-slate-500 ${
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
                  markEditorDirty();
                }}
                placeholder="Type or edit corrected script text here..."
                className={`malayalam-prose mt-4 min-h-[340px] sm:min-h-[380px] w-full resize-y rounded-lg border p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none dark:bg-slate-950/70 dark:text-slate-100 dark:placeholder:text-slate-500 ${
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
