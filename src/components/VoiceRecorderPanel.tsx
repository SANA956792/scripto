import React, { useEffect, useRef, useState } from 'react';
import {
  FileAudio,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { auth } from '../lib/firebase';
import {
  LANGUAGE_OPTIONS,
  LanguageMode,
  PLATFORM_OPTIONS,
  PlatformFormat,
  ProjectSummary,
  RecordingItem,
  TranscriptItem,
} from '../types/studio';
import { parseJsonResponse } from '../utils/httpResponse';

interface VoiceRecorderPanelProps {
  mode: 'record' | 'upload';
  projects: ProjectSummary[];
  initialProjectId?: string | null;
  onSuccessNavigate: (
    projectId: string,
    meta?: { transcribed?: boolean; wordCount?: number }
  ) => void;
}

const MAX_SIZE_BYTES = 50 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'm4a',
  'aac',
  'ogg',
  'oga',
  'opus',
  'flac',
  'webm',
  'mp4',
]);

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const VoiceRecorderPanel: React.FC<VoiceRecorderPanelProps> = ({
  mode,
  projects,
  initialProjectId,
  onSuccessNavigate,
}) => {
  const { apiFetch } = useAuth();

  // Target project & settings
  const [targetMode, setTargetMode] = useState<'new' | 'existing'>(
    initialProjectId ? 'existing' : 'new'
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialProjectId || projects[0]?.id || ''
  );
  const [title, setTitle] = useState('');
  const [languageMode, setLanguageMode] = useState<LanguageMode>('auto');
  const [platformFormat, setPlatformFormat] =
    useState<PlatformFormat>('youtube_video');

  // Recording state
  const [recState, setRecState] = useState<
    'idle' | 'recording' | 'paused' | 'recorded'
  >('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [detectedDuration, setDetectedDuration] = useState(0);

  // Upload file state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [transcriptionStage, setTranscriptionStage] = useState<string | null>(
    null
  );

  // Processing & errors
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [savedRecordingId, setSavedRecordingId] = useState<string | null>(null);
  const [savedProjectId, setSavedProjectId] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialProjectId) {
      setTargetMode('existing');
      setSelectedProjectId(initialProjectId);
    }
  }, [initialProjectId]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => undefined);
      }
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  const drawWaveform = () => {
    const canvas = canvasRef.current;
    const analyser = analyserRef.current;
    if (!canvas || !analyser) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      animFrameRef.current = requestAnimationFrame(render);
      analyser.getByteTimeDomainData(dataArray);

      const width = canvas.width;
      const height = canvas.height;
      ctx.clearRect(0, 0, width, height);

      ctx.lineWidth = 2;
      ctx.strokeStyle = '#4f46e5';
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
  };

  const stopTracksAndAnalyser = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
  };

  const startRecording = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setSavedRecordingId(null);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorMsg(
        'Microphone recording is not supported in this browser. Please upload an audio file instead.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;

      // Setup live waveform analyser
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      const audioCtx = new AudioCtx();
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      analyserRef.current = analyser;

      const preferredMimes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const chosenMime = preferredMimes.find((m) =>
        MediaRecorder.isTypeSupported(m)
      );
      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);

      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const mime = recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: mime });
        const url = URL.createObjectURL(blob);
        setAudioBlob(blob);
        setAudioUrl(url);
        setRecState('recorded');
        stopTracksAndAnalyser();
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250);
      setElapsedSeconds(0);
      setRecState('recording');

      timerRef.current = window.setInterval(() => {
        setElapsedSeconds((prev) => prev + 1);
      }, 1000);

      requestAnimationFrame(drawWaveform);
    } catch (err: unknown) {
      const name = (err as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setErrorMsg(
          'Microphone permission was denied. Please enable microphone access in your browser site settings and try again.'
        );
      } else if (name === 'NotFoundError') {
        setErrorMsg(
          'No microphone device was detected. Connect a microphone or upload an existing audio file.'
        );
      } else {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Unable to access microphone.'
        );
      }
      stopTracksAndAnalyser();
    }
  };

  const pauseRecording = () => {
    const rec = mediaRecorderRef.current;
    if (rec && rec.state === 'recording') {
      rec.pause();
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      setRecState('paused');
    }
  };

  const resumeRecording = () => {
    const rec = mediaRecorderRef.current;
    if (rec && rec.state === 'paused') {
      rec.resume();
      timerRef.current = window.setInterval(() => {
        setElapsedSeconds((prev) => prev + 1);
      }, 1000);
      setRecState('recording');
    }
  };

  const stopRecording = () => {
    const rec = mediaRecorderRef.current;
    if (rec && (rec.state === 'recording' || rec.state === 'paused')) {
      setDetectedDuration(elapsedSeconds);
      rec.stop();
    }
  };

  const discardRecording = () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    setAudioBlob(null);
    setAudioUrl(null);
    setSelectedFile(null);
    setUploadProgress(null);
    setTranscriptionStage(null);
    setElapsedSeconds(0);
    setDetectedDuration(0);
    setSavedRecordingId(null);
    setSavedProjectId(null);
    setRecState('idle');
    setErrorMsg(null);
    setStatusMsg(null);
  };

  const handleFilePicked = (file: File | null) => {
    setErrorMsg(null);
    setStatusMsg(null);
    setUploadProgress(null);
    setTranscriptionStage(null);
    setSavedRecordingId(null);
    setSavedProjectId(null);
    if (!file) return;

    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const mimeOk =
      file.type.startsWith('audio/') ||
      file.type === 'application/ogg' ||
      file.type === 'video/webm' ||
      file.type === 'video/mp4';

    if (!mimeOk && !ALLOWED_EXTENSIONS.has(ext)) {
      setErrorMsg(
        `Unsupported file format (${file.name}). Please select MP3, WAV, M4A, AAC, OGG, FLAC, or WEBM.`
      );
      return;
    }
    if (file.size === 0) {
      setErrorMsg('The selected audio file is empty.');
      return;
    }
    if (file.size > MAX_SIZE_BYTES) {
      setErrorMsg(
        `File exceeds the 50 MB limit (${formatBytes(file.size)}). Split longer files into parts under 50 MB.`
      );
      return;
    }

    if (audioUrl) URL.revokeObjectURL(audioUrl);
    const url = URL.createObjectURL(file);
    setSelectedFile(file);
    setAudioBlob(file);
    setAudioUrl(url);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^.]+$/, ''));
    }

    // Probe audio duration via HTMLAudioElement
    const probe = new Audio(url);
    probe.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(probe.duration)) {
        setDetectedDuration(Math.round(probe.duration));
      }
    });
  };

  const uploadFormDataWithProgress = async (
    formData: FormData,
    forceRefreshToken = false
  ): Promise<{ recording: RecordingItem; projectId: string }> => {
    await auth.authStateReady().catch(() => undefined);
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error('Authentication required. Please sign in to upload audio.');
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new Error(
        'You are offline. Connect to the internet to upload your audio.'
      );
    }

    const token = await currentUser.getIdToken(forceRefreshToken);

    const runXhr = (bearerToken: string) =>
      new Promise<{ status: number; responseText: string; contentType: string }>(
        (resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/api/recordings', true);
          xhr.setRequestHeader('Authorization', `Bearer ${bearerToken}`);
          xhr.timeout = 5 * 60 * 1000;

          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable && ev.total > 0) {
              const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
              setUploadProgress(pct);
            }
          };

          xhr.onload = () => {
            resolve({
              status: xhr.status,
              responseText: xhr.responseText || '',
              contentType: (xhr.getResponseHeader('content-type') || '').toLowerCase(),
            });
          };

          xhr.onerror = () => {
            reject(
              new Error(
                'Network error while uploading audio. Please check your connection and try again.'
              )
            );
          };

          xhr.ontimeout = () => {
            reject(
              new Error(
                'Audio upload timed out. Please check your internet speed and try again.'
              )
            );
          };

          xhr.send(formData);
        }
      );

    let result = await runXhr(token);
    if (result.status === 401 && !forceRefreshToken) {
      const freshToken = await currentUser.getIdToken(true);
      result = await runXhr(freshToken);
    }

    const trimmed = result.responseText.trim();
    if (trimmed.startsWith('<!doctype') || trimmed.startsWith('<html') || trimmed.startsWith('<')) {
      throw new Error(
        `Server returned an unexpected HTML response during upload (HTTP ${result.status}). Please try again.`
      );
    }

    let parsed: { recording?: RecordingItem; projectId?: string; error?: string };
    try {
      parsed = trimmed ? JSON.parse(trimmed) : {};
    } catch {
      throw new Error(
        `Server returned an invalid upload response (HTTP ${result.status}).`
      );
    }

    if (result.status < 200 || result.status >= 300 || !parsed.recording || !parsed.projectId) {
      throw new Error(parsed.error || `Audio upload failed (HTTP ${result.status}).`);
    }

    return {
      recording: parsed.recording,
      projectId: parsed.projectId,
    };
  };

  const saveRecordingToServer = async (): Promise<{
    recordingId: string;
    projectId: string;
  } | null> => {
    const fileToSend = mode === 'upload' ? selectedFile : audioBlob;
    if (!fileToSend) {
      setErrorMsg('Record or select an audio file before uploading.');
      return null;
    }

    setIsSaving(true);
    setErrorMsg(null);
    setUploadProgress(0);
    setTranscriptionStage('Uploading audio');
    setStatusMsg('Uploading original audio file to studio storage...');

    try {
      const formData = new FormData();
      const filename =
        mode === 'upload' && selectedFile
          ? selectedFile.name
          : `voice_recording_${Date.now()}.webm`;

      formData.append('audio', fileToSend, filename);
      formData.append('sourceType', mode === 'record' ? 'microphone' : 'upload');
      formData.append(
        'durationSeconds',
        String(detectedDuration || elapsedSeconds || 0)
      );
      formData.append(
        'title',
        title.trim() ||
          (mode === 'record'
            ? `Voice Recording ${new Date().toLocaleTimeString('en-IN')}`
            : filename.replace(/\.[^.]+$/, ''))
      );
      formData.append('languageMode', languageMode);
      formData.append('platformFormat', platformFormat);

      if (targetMode === 'existing' && selectedProjectId) {
        formData.append('projectId', selectedProjectId);
      }

      const data = await uploadFormDataWithProgress(formData);
      setUploadProgress(100);
      setSavedRecordingId(data.recording.id);
      setSavedProjectId(data.projectId);
      setStatusMsg('Original audio uploaded and preserved.');
      return {
        recordingId: data.recording.id,
        projectId: data.projectId,
      };
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to upload audio file.'
      );
      setStatusMsg(null);
      setUploadProgress(null);
      setTranscriptionStage(null);
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveAndTranscribe = async () => {
    setErrorMsg(null);
    let recId = savedRecordingId;
    let projId = savedProjectId;

    if (!recId || !projId) {
      const saved = await saveRecordingToServer();
      if (!saved) return;
      recId = saved.recordingId;
      projId = saved.projectId;
    }

    setIsTranscribing(true);
    setTranscriptionStage('Transcribing speech');
    setStatusMsg(
      'Transcribing entire Malayalam & English audio verbatim... Please wait.'
    );

    try {
      const mergeMode = targetMode === 'existing' ? 'append' : 'replace';
      const startRes = await apiFetch(`/api/recordings/${recId}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          languageHint: languageMode,
          mergeMode,
          confirmOverwrite: mergeMode === 'replace',
          async: true,
        }),
      });

      const startData = await parseJsonResponse<{
        status?: string;
        transcript?: TranscriptItem;
        error?: string;
      }>(startRes, 'Failed to start audio transcription.');

      let finalTranscript: TranscriptItem | null = startData.transcript || null;

      if (!finalTranscript) {
        const startedAt = Date.now();
        const maxWaitMs = 8 * 60 * 1000;
        while (Date.now() - startedAt < maxWaitMs) {
          await new Promise((r) => setTimeout(r, 1200));
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          setTranscriptionStage(`Transcribing full audio (${elapsedSec}s)`);

          const statusRes = await apiFetch(`/api/recordings/${recId}/status`);
          const statusData = await parseJsonResponse<{
            recording: RecordingItem;
            transcript: TranscriptItem | null;
            projectId: string;
          }>(statusRes, 'Unable to check transcription progress.');

          const rec = statusData.recording;
          if (
            rec.status === 'transcribed' ||
            rec.transcriptionStatus === 'completed'
          ) {
            finalTranscript = statusData.transcript;
            projId = statusData.projectId || projId;
            break;
          }
          if (rec.status === 'error' || rec.transcriptionStatus === 'error') {
            throw new Error(
              rec.errorMessage || 'Audio transcription failed. Please retry.'
            );
          }
        }

        if (!finalTranscript) {
          throw new Error(
            'Transcription is taking longer than expected. Check My Scripts in a moment to view the completed transcript.'
          );
        }
      }

      setTranscriptionStage('Completed');
      setStatusMsg(
        'Transcription complete! Inserting full text into your Script Editor...'
      );
      onSuccessNavigate(projId, {
        transcribed: true,
        wordCount: finalTranscript.wordCount,
      });
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Transcription failed. Please retry.'
      );
      setStatusMsg(null);
      setTranscriptionStage(null);
    } finally {
      setIsTranscribing(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-5 dark:border-slate-800">
          <div>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
              {mode === 'record' ? 'New Voice Recording' : 'Upload Audio File'}
            </h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              {mode === 'record'
                ? 'Capture Malayalam, English, or mixed speech directly from your microphone.'
                : 'Upload MP3, WAV, M4A, AAC, OGG, FLAC, or WEBM audio (up to 25 MB).'}
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <ShieldCheck className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span>Audio is securely sent to our AI provider only when you transcribe.</span>
          </div>
        </div>

        {/* Script Metadata & Target Selection */}
        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Script / Recording Title
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., Kerala Tech Podcast Episode 12"
              className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Spoken Language Mode
            </label>
            <select
              value={languageMode}
              onChange={(e) => setLanguageMode(e.target.value as LanguageMode)}
              className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Target Platform Format
            </label>
            <select
              value={platformFormat}
              onChange={(e) => setPlatformFormat(e.target.value as PlatformFormat)}
              className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {PLATFORM_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.aspect})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Destination Script Project
            </label>
            <div className="mt-1.5 flex gap-2">
              <button
                type="button"
                onClick={() => setTargetMode('new')}
                className={`rounded-lg px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  targetMode === 'new'
                    ? 'bg-indigo-600 text-white'
                    : 'border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                Create New Script
              </button>
              {projects.length > 0 && (
                <select
                  value={targetMode === 'existing' ? selectedProjectId : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      setTargetMode('existing');
                      setSelectedProjectId(e.target.value);
                    }
                  }}
                  className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="">Attach to existing script...</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        </div>

        {/* Capture / Upload Surface */}
        {mode === 'record' ? (
          <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-6 dark:border-slate-800 dark:bg-slate-950">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div
                  className={`flex h-11 w-11 items-center justify-center rounded-xl ${
                    recState === 'recording'
                      ? 'bg-rose-600 text-white'
                      : 'bg-indigo-600 text-white'
                  }`}
                >
                  <Mic className="h-5 w-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium text-slate-900 dark:text-slate-100">
                    {recState === 'recording' && (
                      <>
                        <span className="h-2 w-2 rounded-full bg-rose-500 animate-pulse" />
                        <span>Recording Live</span>
                      </>
                    )}
                    {recState === 'paused' && <span>Recording Paused</span>}
                    {recState === 'recorded' && <span>Recording Ready</span>}
                    {recState === 'idle' && <span>Microphone Ready</span>}
                  </div>
                  <div className="font-mono-tabular text-xs text-slate-500 dark:text-slate-400">
                    Duration: {formatDuration(elapsedSeconds)}
                    {audioBlob ? ` · ${formatBytes(audioBlob.size)}` : ''}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {recState === 'idle' && (
                  <button
                    type="button"
                    onClick={startRecording}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
                  >
                    <Mic className="h-4 w-4" />
                    Start Recording
                  </button>
                )}

                {recState === 'recording' && (
                  <>
                    <button
                      type="button"
                      onClick={pauseRecording}
                      className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap shrink-0"
                    >
                      <Pause className="h-4 w-4" />
                      Pause
                    </button>
                    <button
                      type="button"
                      onClick={stopRecording}
                      className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 whitespace-nowrap shrink-0"
                    >
                      <Square className="h-4 w-4" />
                      Stop
                    </button>
                  </>
                )}

                {recState === 'paused' && (
                  <>
                    <button
                      type="button"
                      onClick={resumeRecording}
                      className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 whitespace-nowrap shrink-0"
                    >
                      <Play className="h-4 w-4" />
                      Resume
                    </button>
                    <button
                      type="button"
                      onClick={stopRecording}
                      className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 whitespace-nowrap shrink-0"
                    >
                      <Square className="h-4 w-4" />
                      Stop
                    </button>
                  </>
                )}

                {recState === 'recorded' && (
                  <button
                    type="button"
                    onClick={discardRecording}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Record Again
                  </button>
                )}
              </div>
            </div>

            <div className="mt-5">
              <canvas
                ref={canvasRef}
                width={800}
                height={96}
                className="h-24 w-full rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
              />
            </div>

            {audioUrl && recState === 'recorded' && (
              <div className="mt-5 flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:items-center sm:justify-between">
                <audio controls src={audioUrl} className="w-full sm:max-w-md" />
                <button
                  type="button"
                  onClick={discardRecording}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete Recording
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="mt-6">
            <label
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                handleFilePicked(e.dataTransfer.files?.[0] || null);
              }}
              className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50 px-6 py-10 text-center transition-colors hover:border-indigo-400 hover:bg-indigo-50/30 dark:border-slate-700 dark:bg-slate-950 dark:hover:border-indigo-500"
            >
              <Upload className="h-8 w-8 text-indigo-600 dark:text-indigo-400" />
              <p className="mt-3 text-sm font-medium text-slate-900 dark:text-slate-100">
                Drop your Malayalam or English audio file here, or click to browse
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                MP3, WAV, M4A, AAC, OGG, FLAC, WEBM · Maximum 50 MB
              </p>
              <input
                type="file"
                accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.webm"
                className="hidden"
                onChange={(e) => handleFilePicked(e.target.files?.[0] || null)}
              />
            </label>

            {selectedFile && audioUrl && (
              <div className="mt-4 flex flex-col gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3 min-w-0">
                  <FileAudio className="h-6 w-6 shrink-0 text-indigo-600 dark:text-indigo-400" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                      {selectedFile.name}
                    </p>
                    <p className="font-mono-tabular text-xs text-slate-500 dark:text-slate-400">
                      {formatBytes(selectedFile.size)} ·{' '}
                      {detectedDuration > 0
                        ? formatDuration(detectedDuration)
                        : 'Ready'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <audio controls src={audioUrl} className="max-w-xs" />
                  <button
                    type="button"
                    onClick={discardRecording}
                    className="rounded-lg p-2 text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
                    title="Remove file"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Errors & Progress Status */}
        {errorMsg && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
          >
            {errorMsg}
          </div>
        )}

        {(statusMsg || uploadProgress !== null) && !errorMsg && (
          <div className="mt-4 space-y-2.5 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                {(isSaving || isTranscribing) && (
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                )}
                <span className="truncate">{statusMsg}</span>
              </div>
              {uploadProgress !== null && isSaving ? (
                <span className="font-mono-tabular text-xs font-semibold shrink-0">
                  {uploadProgress}%
                </span>
              ) : transcriptionStage ? (
                <span className="font-mono-tabular text-xs font-semibold shrink-0">
                  {transcriptionStage}
                </span>
              ) : null}
            </div>
            {uploadProgress !== null && isSaving && (
              <div className="h-2 w-full overflow-hidden rounded-full bg-indigo-200/80 dark:bg-indigo-900/60">
                <div
                  className="h-full rounded-full bg-indigo-600 transition-all duration-200"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            )}
            {isTranscribing && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-indigo-200/80 dark:bg-indigo-900/60">
                <div className="h-full w-2/3 animate-pulse rounded-full bg-indigo-600" />
              </div>
            )}
          </div>
        )}

        {/* Action Buttons */}
        <div className="mt-6 flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-5 dark:border-slate-800">
          <button
            type="button"
            disabled={!audioBlob || isSaving || isTranscribing}
            onClick={saveRecordingToServer}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 whitespace-nowrap shrink-0"
          >
            <Save className="h-4 w-4" />
            Save Audio Only
          </button>
          <button
            type="button"
            disabled={!audioBlob || isSaving || isTranscribing}
            onClick={handleSaveAndTranscribe}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {isTranscribing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
            {isTranscribing ? 'Transcribing Speech...' : 'Save & Transcribe Audio'}
          </button>
        </div>
      </div>
    </div>
  );
};
