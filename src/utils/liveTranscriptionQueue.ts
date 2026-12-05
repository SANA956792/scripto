/**
 * Client-side audio batching, queue coalescing, and Gemini free-tier rate/backoff
 * helpers for Scripto live dictation.
 */

export const LIVE_AUDIO_SAMPLE_RATE = 16000;

/** Minimum spoken duration (ms) before a natural speech pause can trigger an upload batch. */
export const LIVE_BATCH_MIN_SPEECH_MS = 10_000;

/** Sustained pause (ms) after LIVE_BATCH_MIN_SPEECH_MS before flushing a batch. */
export const LIVE_BATCH_PAUSE_MS = 2_000;

/** Maximum continuous utterance duration (ms) before automatically rotating a batch (~20s). */
export const LIVE_BATCH_MAX_WINDOW_MS = 20_000;

/** Minimum interval (ms) between automatic live-chunk API calls (~2.85 req/min <= 3 RPM). */
export const LIVE_MIN_REQUEST_INTERVAL_MS = 21_000;

/** Maximum samples (~60s at 16kHz) coalesced into a single WAV upload after a cooldown. */
export const LIVE_MAX_COALESCE_SAMPLES = LIVE_AUDIO_SAMPLE_RATE * 60;

/** Minimum samples (~0.25s) worth uploading on manual Pause/Stop force flush. */
export const LIVE_FORCE_MIN_SAMPLES = 4_000;

/** Minimum samples (~1.5s) worth uploading during continuous live batching. */
export const LIVE_AUTO_MIN_SAMPLES = 24_000;

/** Maximum automatic 429 retry attempts before pausing auto-retry and waiting for user action. */
export const LIVE_MAX_AUTO_QUOTA_RETRIES = 3;

export function shouldFlushLiveAudioBatch(params: {
  hasSpeech: boolean;
  bufferedSamples: number;
  utteranceDurationMs: number;
  silenceDurationMs: number;
  force: boolean;
}): boolean {
  if (!params.hasSpeech) return false;
  if (params.force) {
    return params.bufferedSamples >= LIVE_FORCE_MIN_SAMPLES;
  }
  if (params.bufferedSamples < LIVE_AUTO_MIN_SAMPLES) {
    return false;
  }
  if (params.utteranceDurationMs >= LIVE_BATCH_MAX_WINDOW_MS) {
    return true;
  }
  return (
    params.utteranceDurationMs >= LIVE_BATCH_MIN_SPEECH_MS &&
    params.silenceDurationMs >= LIVE_BATCH_PAUSE_MS
  );
}

/**
 * Computes wait seconds using exponential backoff (20s -> 40s -> 60s) while always
 * respecting Google's retryDelay / Retry-After when longer.
 */
export function computeQuotaBackoffSeconds(
  retryAttempt: number,
  serverRetryAfterSeconds?: number
): number {
  const safeAttempt = Math.max(0, Math.floor(retryAttempt));
  const expSeconds = Math.min(60, 20 * Math.pow(2, safeAttempt));
  const serverSeconds =
    typeof serverRetryAfterSeconds === 'number' &&
    Number.isFinite(serverRetryAfterSeconds) &&
    serverRetryAfterSeconds > 0
      ? Math.ceil(serverRetryAfterSeconds)
      : 0;
  return Math.min(300, Math.max(expSeconds, serverSeconds));
}

export function countQueuedPcmSamples(queue: Int16Array[][]): number {
  let total = 0;
  for (const batch of queue) {
    for (const chunk of batch) {
      total += chunk.length;
    }
  }
  return total;
}

export function estimatePcmSeconds(samples: number): number {
  if (samples <= 0) return 0;
  return Math.max(1, Math.round(samples / LIVE_AUDIO_SAMPLE_RATE));
}

/**
 * Pops one or more queued PCM batches from the front of `queue`, coalescing them
 * into a single chronological chunk array (up to `maxSamples`) so accumulated speech
 * uses only one Gemini transcription request after a rate-limit cooldown.
 */
export function takeCoalescedPcmBatch(
  queue: Int16Array[][],
  maxSamples = LIVE_MAX_COALESCE_SAMPLES
): {
  batch: Int16Array[];
  poppedBatches: Int16Array[][];
  remaining: Int16Array[][];
  totalSamples: number;
} {
  if (queue.length === 0) {
    return { batch: [], poppedBatches: [], remaining: [], totalSamples: 0 };
  }

  const batch: Int16Array[] = [];
  const poppedBatches: Int16Array[][] = [];
  let totalSamples = 0;
  let index = 0;

  while (index < queue.length) {
    const candidate = queue[index];
    let candidateSamples = 0;
    for (const chunk of candidate) {
      candidateSamples += chunk.length;
    }
    if (index > 0 && totalSamples + candidateSamples > maxSamples) {
      break;
    }
    poppedBatches.push(candidate);
    for (const chunk of candidate) {
      if (chunk.length > 0) {
        batch.push(chunk);
      }
    }
    totalSamples += candidateSamples;
    index += 1;
    if (totalSamples >= maxSamples) {
      break;
    }
  }

  return {
    batch,
    poppedBatches,
    remaining: queue.slice(index),
    totalSamples,
  };
}

export function formatQuotaCooldownMessage(params: {
  countdownSeconds: number;
  bufferedSeconds: number;
  retriesExhausted?: boolean;
}): string {
  const bufferedText =
    params.bufferedSeconds > 0
      ? `Your recorded audio (${params.bufferedSeconds}s) is safely buffered and will not be lost.`
      : 'Your script text and full audio recording remain safely preserved.';

  if (params.retriesExhausted) {
    return `Gemini free-tier transcription quota is currently exhausted (3 requests/min limit). ${bufferedText} Click "Transcribe Buffered Audio" after a short wait or use a billing-enabled API key.`;
  }

  const waitPart =
    params.countdownSeconds > 0
      ? `Retrying automatically in ${params.countdownSeconds}s...`
      : 'Preparing to transcribe buffered audio...';

  return `Gemini free-tier transcription limit reached (3 requests/min). ${bufferedText} ${waitPart}`;
}
