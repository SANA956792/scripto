import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import fs from 'node:fs/promises';
import type { TranscriptSegment } from '../db/schema.ts';
import {
  formatBlocksToScriptText,
  FormattedScriptBlock,
  hasFirstPersonShiftViolation,
  normalizeFormattedScriptSpacing,
  organizeIntoCleanParagraphs,
  ScriptFormatType,
  splitTextIntoFormattingChunks,
} from '../utils/scriptFormatter.ts';
import {
  fallbackManglishToMalayalam,
  hasLikelyManglish,
} from '../utils/manglishTransliterator.ts';

export class GeminiApiError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new GeminiApiError(
      503,
      'AI_UNCONFIGURED',
      'AI service is not configured. Please add GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export class GeminiQuotaError extends Error {
  statusCode = 429;
  code = 'RESOURCE_EXHAUSTED';
  retryAfterSeconds?: number;

  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'GeminiQuotaError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const modelCooldownUntil = new Map<string, number>();
let transcriptionQueueTail: Promise<unknown> = Promise.resolve();
let transcriptionCooldownUntil = 0;

export function resetTranscriptionQueueState(): void {
  transcriptionQueueTail = Promise.resolve();
  transcriptionCooldownUntil = 0;
}

function extractReadableGeminiMessage(err: unknown): string {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  const trimmed = raw.trim();
  // @google/genai often wraps JSON payload like {"error":{"code":503,"message":"...","status":"UNAVAILABLE"}}
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
        message?: string;
      };
      const innerMsg = parsed?.error?.message || parsed?.message;
      const innerStatus = parsed?.error?.status;
      if (typeof innerMsg === 'string' && innerMsg.trim()) {
        return innerStatus ? `${innerMsg.trim()} (${innerStatus})` : innerMsg.trim();
      }
    } catch {
      // Fall back to raw text
    }
  }
  return trimmed || 'Unknown AI service error.';
}

function getErrStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const anyErr = err as { status?: number; code?: number; message?: string };
  if (typeof anyErr.status === 'number') return anyErr.status;
  if (typeof anyErr.code === 'number') return anyErr.code;
  const msg = typeof anyErr.message === 'string' ? anyErr.message : '';
  const codeMatch = msg.match(/"code":\s*(\d{3})/);
  return codeMatch ? Number(codeMatch[1]) : undefined;
}

function isQuotaOrRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = getErrStatus(err);
  if (status === 429) return true;
  const msg = extractReadableGeminiMessage(err);
  return (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.toLowerCase().includes('quota') ||
    msg.toLowerCase().includes('rate limit')
  );
}

function isAuthOrKeyError(err: unknown): boolean {
  const status = getErrStatus(err);
  const msg = extractReadableGeminiMessage(err).toLowerCase();
  return (
    status === 401 ||
    status === 403 ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('permission_denied') ||
    msg.includes('unauthorized')
  );
}

function isModelNotFoundError(err: unknown): boolean {
  const status = getErrStatus(err);
  const msg = extractReadableGeminiMessage(err).toLowerCase();
  return status === 404 || msg.includes('not_found') || msg.includes('is not found');
}

export function extractRetrySeconds(err: unknown): number | undefined {
  if (err && typeof err === 'object') {
    const anyErr = err as {
      retryAfterSeconds?: unknown;
      headers?: Record<string, unknown>;
      response?: { headers?: { get?: (name: string) => string | null } };
    };
    if (
      typeof anyErr.retryAfterSeconds === 'number' &&
      Number.isFinite(anyErr.retryAfterSeconds) &&
      anyErr.retryAfterSeconds > 0
    ) {
      return Math.min(300, Math.max(1, Math.ceil(anyErr.retryAfterSeconds)));
    }
    const rawHeader =
      typeof anyErr.headers?.['retry-after'] === 'string'
        ? anyErr.headers['retry-after']
        : typeof anyErr.response?.headers?.get === 'function'
          ? anyErr.response.headers.get('retry-after')
          : null;
    if (rawHeader) {
      const parsedHeader = Number(rawHeader.trim());
      if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
        return Math.min(300, Math.max(1, Math.ceil(parsedHeader)));
      }
    }
  }

  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : JSON.stringify(err ?? '');

  const jsonDelayStr = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (jsonDelayStr) {
    const sec = Math.ceil(Number(jsonDelayStr[1]));
    if (Number.isFinite(sec) && sec > 0) return Math.min(300, sec);
  }

  const jsonDelayObj = msg.match(
    /"retryDelay"\s*:\s*\{\s*"seconds"\s*:\s*(\d+)/i
  );
  if (jsonDelayObj) {
    const sec = Math.ceil(Number(jsonDelayObj[1]));
    if (Number.isFinite(sec) && sec > 0) return Math.min(300, sec);
  }

  const textDelay = msg.match(
    /(?:retry\s+(?:in|after)|try\s+again\s+in)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)\b/i
  );
  if (textDelay) {
    const sec = Math.ceil(Number(textDelay[1]));
    if (Number.isFinite(sec) && sec > 0) return Math.min(300, sec);
  }

  return undefined;
}

function buildTranscribeQuotaMessage(retryAfterSeconds?: number): string {
  const waitHint =
    retryAfterSeconds && retryAfterSeconds > 0
      ? ` Please wait about ${retryAfterSeconds}s before retrying.`
      : ' Please wait a short moment before retrying.';
  return `Gemini free-tier transcription quota reached (RESOURCE_EXHAUSTED — 3 requests/min on gemini-3.5-transcribe).${waitHint} Your audio remains safely preserved.`;
}

function classifyGeminiFailure(err: unknown): GeminiQuotaError | GeminiApiError {
  if (err instanceof GeminiQuotaError || err instanceof GeminiApiError) {
    return err;
  }
  if (isQuotaOrRateLimitError(err)) {
    const retrySec = extractRetrySeconds(err);
    return new GeminiQuotaError(buildTranscribeQuotaMessage(retrySec), retrySec);
  }
  if (isAuthOrKeyError(err)) {
    return new GeminiApiError(
      403,
      'API_KEY_INVALID',
      `Gemini API authentication failed: ${extractReadableGeminiMessage(err)}. Please verify GEMINI_API_KEY in Settings > Secrets.`
    );
  }
  if (isModelNotFoundError(err)) {
    return new GeminiApiError(
      502,
      'MODEL_NOT_FOUND',
      `AI model unavailable: ${extractReadableGeminiMessage(err)}`
    );
  }
  if (isRetryableUpstreamError(err)) {
    return new GeminiApiError(
      503,
      'UPSTREAM_UNAVAILABLE',
      `AI service is temporarily busy or unreachable: ${extractReadableGeminiMessage(err)}. Please try again.`
    );
  }
  return new GeminiApiError(
    502,
    'AI_REQUEST_FAILED',
    `AI processing error: ${extractReadableGeminiMessage(err)}`
  );
}

type GenerateContentParams = Parameters<GoogleGenAI['models']['generateContent']>[0];

async function generateContentWithQuotaFallback(params: {
  mode?: 'live' | 'full';
  buildRequest: (model: string) => GenerateContentParams;
}) {
  const ai = getGeminiClient();
  const candidates =
    params.mode === 'live'
      ? ['gemini-3.1-flash-lite', 'gemini-4-hydrogen']
      : ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

  const now = Date.now();
  const activeCandidates = candidates.filter((model) => {
    const until = modelCooldownUntil.get(model) ?? 0;
    return now >= until;
  });

  // Ensure we always still attempt at least the fastest fallback if all models hit short transient cooldowns
  const modelsToTry =
    activeCandidates.length > 0
      ? activeCandidates
      : ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'];

  let lastQuotaErr: unknown = null;
  let lastTransientErr: unknown = null;
  let lastNotFoundErr: unknown = null;

  const tryPass = async (models: string[]) => {
    for (const model of models) {
      try {
        return await ai.models.generateContent(params.buildRequest(model));
      } catch (err) {
        if (isQuotaOrRateLimitError(err)) {
          lastQuotaErr = err;
          const retrySec = extractRetrySeconds(err);
          const cooldownMs = retrySec
            ? Math.min(retrySec * 1000, 15 * 60 * 1000)
            : 2 * 60 * 1000;
          modelCooldownUntil.set(model, Date.now() + cooldownMs);
          continue;
        }
        if (isModelNotFoundError(err)) {
          lastNotFoundErr = err;
          modelCooldownUntil.set(model, Date.now() + 10 * 60 * 1000);
          continue;
        }
        if (isRetryableUpstreamError(err)) {
          lastTransientErr = err;
          // Short 90s cooldown for 503 high-demand model so fallback model serves immediately
          modelCooldownUntil.set(model, Date.now() + 90 * 1000);
          continue;
        }
        throw classifyGeminiFailure(err);
      }
    }
    return null;
  };

  const firstPass = await tryPass(modelsToTry);
  if (firstPass) return firstPass;

  // If failure was purely transient 503/5xx/network, retry the fallback list once after 1.2s
  if (lastTransientErr && !lastQuotaErr) {
    await new Promise((r) => setTimeout(r, 1200));
    const secondPass = await tryPass(['gemini-3.1-flash-lite', 'gemini-4-hydrogen']);
    if (secondPass) return secondPass;
  }

  if (lastTransientErr) {
    throw classifyGeminiFailure(lastTransientErr);
  }
  if (lastNotFoundErr && !lastQuotaErr) {
    throw classifyGeminiFailure(lastNotFoundErr);
  }

  const retryAfter = extractRetrySeconds(lastQuotaErr);
  throw new GeminiQuotaError(
    'AI text quota on the free tier has been exceeded (RESOURCE_EXHAUSTED). Live voice transcription continues uninterrupted; try again shortly or upgrade to a billing-enabled API key in Settings > Secrets.',
    retryAfter
  );
}

export interface TranscriptionResult {
  originalText: string;
  detectedLanguage: 'malayalam' | 'english' | 'mixed';
  segments: TranscriptSegment[];
  wordCount: number;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function normalizeMimeType(mimeType: string): string {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  if (base === 'audio/m4a' || base === 'audio/x-m4a' || base === 'video/mp4') {
    return 'audio/mp4';
  }
  if (
    base === 'audio/wave' ||
    base === 'audio/x-wav' ||
    base === 'audio/vnd.wave'
  ) {
    return 'audio/wav';
  }
  if (base === 'audio/mp3' || base === 'audio/mpeg3') return 'audio/mpeg';
  if (base === 'application/ogg' || base === 'audio/opus') return 'audio/ogg';
  if (base === 'audio/x-flac') return 'audio/flac';
  if (base === 'video/webm') return 'audio/webm';
  return base || 'audio/webm';
}

function isRetryableUpstreamError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (isQuotaOrRateLimitError(err)) return false;
  const anyErr = err as { status?: number; code?: number; message?: string };
  if (anyErr.status === 500 || anyErr.status === 502 || anyErr.status === 503 || anyErr.status === 504) {
    return true;
  }
  const msg = (anyErr.message || String(err)).toLowerCase();
  return (
    msg.includes('unavailable') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('internal error')
  );
}

export async function executeQueuedTranscription<T>(
  invoke: () => Promise<T>,
  options: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    maxServerWaitMs?: number;
  } = {}
): Promise<T> {
  const sleepFn =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = options.now ?? (() => Date.now());
  const maxServerWaitMs = options.maxServerWaitMs ?? 10_000;

  const task = async (): Promise<T> => {
    const cooldownLeftMs = transcriptionCooldownUntil - nowFn();
    if (cooldownLeftMs > maxServerWaitMs) {
      const waitSec = Math.ceil(cooldownLeftMs / 1000);
      throw new GeminiQuotaError(buildTranscribeQuotaMessage(waitSec), waitSec);
    }
    if (cooldownLeftMs > 0) {
      await sleepFn(cooldownLeftMs);
    }

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const result = await invoke();
        transcriptionCooldownUntil = 0;
        return result;
      } catch (err) {
        if (isQuotaOrRateLimitError(err)) {
          const googleRetrySec = extractRetrySeconds(err);
          const expBackoffSec = 2 * Math.pow(2, attempt); // 2s -> 4s -> 8s
          const waitSec = googleRetrySec
            ? Math.max(googleRetrySec, expBackoffSec)
            : expBackoffSec;

          transcriptionCooldownUntil = Math.max(
            transcriptionCooldownUntil,
            nowFn() + waitSec * 1000
          );

          const waitMs = waitSec * 1000;
          if (attempt < maxAttempts - 1 && waitMs <= maxServerWaitMs) {
            await sleepFn(waitMs);
            continue;
          }

          throw new GeminiQuotaError(buildTranscribeQuotaMessage(waitSec), waitSec);
        }

        if (isRetryableUpstreamError(err) && attempt === 0) {
          await sleepFn(1500);
          continue;
        }

        throw classifyGeminiFailure(err);
      }
    }

    throw new GeminiQuotaError(buildTranscribeQuotaMessage(20), 20);
  };

  const queuedPromise = transcriptionQueueTail.then(task, task);
  transcriptionQueueTail = queuedPromise.then(
    () => undefined,
    () => undefined
  );
  return queuedPromise;
}

export async function transcribeAudioFile(params: {
  filePath: string;
  mimeType: string;
  fileSizeBytes: number;
  languageHint: string;
}): Promise<TranscriptionResult> {
  const ai = getGeminiClient();
  const normalizedMime = normalizeMimeType(params.mimeType);

  const hintInstruction =
    params.languageHint === 'ml'
      ? 'The speaker primarily speaks Malayalam (may include occasional English words).'
      : params.languageHint === 'en'
        ? 'The speaker primarily speaks English.'
        : 'Automatically detect whether the speech is Malayalam, English, or mixed Malayalam-English (code-switching).';

  const transcriptionPrompt = [
    'Transcribe the ENTIRE audio recording completely from 00:00 until the very end of the audio file with maximum verbatim accuracy.',
    hintInstruction,
    'STRICT RULES:',
    '1. Complete Coverage: Transcribe every spoken sentence from start to finish. NEVER stop early, truncate, summarize, or omit later segments.',
    '2. Malayalam Script Preservation: Write all Malayalam speech strictly in Malayalam Unicode script (മലയാളം, Unicode U+0D00–U+0D7F). NEVER translate Malayalam into English or transliterate Malayalam into Latin letters.',
    '3. English Preservation: Write all English words and sentences in standard English letters.',
    '4. Mixed Speech Support: Preserve mixed Malayalam-English (code-switching) naturally in the exact order spoken.',
    '5. No Unrelated Languages: NEVER output Hindi (Devanagari), Kannada, Tamil, Telugu, Arabic, or any unrelated language or script.',
    '6. First-Person & Verbatim Preservation: Keep exact spoken words, perspective ("ഞാൻ", "എനിക്ക്", "I", "my", "we"), and sentence order without inventing or guessing missing words.',
    '7. Formatting: Insert natural paragraph breaks between distinct topics or pauses.',
    '8. Output ONLY the verbatim transcript text without titles, timestamps, markdown code blocks, or commentary.',
  ].join('\n');

  let rawTranscript = '';

  const invokeTranscription = async (): Promise<string> => {
    // Use Gemini Files API for files larger than 8 MB to handle long audio reliably, inlineData otherwise
    if (params.fileSizeBytes > 8 * 1024 * 1024) {
      const uploadedFile = await ai.files.upload({
        file: params.filePath,
        config: { mimeType: normalizedMime },
      });

      try {
        let activeUri = uploadedFile.uri;
        let activeMime = uploadedFile.mimeType || normalizedMime;

        if (uploadedFile.name && uploadedFile.state === 'PROCESSING') {
          const deadline = Date.now() + 90_000;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1500));
            const checked = await ai.files.get({ name: uploadedFile.name });
            if (checked.state === 'ACTIVE') {
              activeUri = checked.uri || activeUri;
              activeMime = checked.mimeType || activeMime;
              break;
            }
            if (checked.state === 'FAILED') {
              throw new Error(
                'Audio file processing failed on the AI transcription service. Please verify the file is valid audio.'
              );
            }
          }
        }

        const response = await ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  fileData: {
                    fileUri: activeUri,
                    mimeType: activeMime,
                  },
                },
                { text: transcriptionPrompt },
              ],
            },
          ],
        });
        return (response.text ?? '').trim();
      } finally {
        if (uploadedFile.name) {
          await ai.files.delete({ name: uploadedFile.name }).catch(() => undefined);
        }
      }
    }

    const fileBuffer = await fs.readFile(params.filePath);
    const base64Audio = fileBuffer.toString('base64');

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: normalizedMime,
              data: base64Audio,
            },
          },
          { text: transcriptionPrompt },
        ],
      },
    });
    return (response.text ?? '').trim();
  };

  rawTranscript = await executeQueuedTranscription(invokeTranscription);

  // Strip accidental markdown fences if any
  rawTranscript = rawTranscript
    .replace(/^```(?:text|markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!rawTranscript) {
    throw new Error(
      'No intelligible speech could be transcribed from this audio file. Please check the recording level or audio clarity.'
    );
  }

  // Analyze detected language & paragraph segments without altering rawTranscript
  let detectedLanguage: 'malayalam' | 'english' | 'mixed' = 'mixed';
  const hasMalayalam = /[\u0D00-\u0D7F]/.test(rawTranscript);
  const hasLatin = /[A-Za-z]/.test(rawTranscript);
  if (hasMalayalam && hasLatin) {
    detectedLanguage = 'mixed';
  } else if (hasMalayalam) {
    detectedLanguage = 'malayalam';
  } else {
    detectedLanguage = 'english';
  }

  const paragraphs = rawTranscript
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const segments: TranscriptSegment[] = (paragraphs.length > 0 ? paragraphs : [rawTranscript]).map(
    (paragraph, idx) => {
      const pMl = /[\u0D00-\u0D7F]/.test(paragraph);
      const pEn = /[A-Za-z]/.test(paragraph);
      return {
        index: idx + 1,
        language: pMl && pEn ? 'mixed' : pMl ? 'malayalam' : 'english',
        text: paragraph,
      };
    }
  );

  return {
    originalText: rawTranscript,
    detectedLanguage,
    segments,
    wordCount: countWords(rawTranscript),
  };
}

export interface LiveChunkTranscriptionResult {
  text: string;
  empty: boolean;
  detectedLanguage: 'malayalam' | 'english' | 'mixed';
}

export async function transcribeLiveAudioChunk(params: {
  audioBuffer: Buffer;
  mimeType: string;
  languageMode: string;
  previousContext?: string;
}): Promise<LiveChunkTranscriptionResult> {
  if (!params.audioBuffer || params.audioBuffer.length < 100) {
    return { text: '', empty: true, detectedLanguage: 'english' };
  }

  const ai = getGeminiClient();
  const normalizedMime = normalizeMimeType(params.mimeType);

  const hintInstruction =
    params.languageMode === 'ml'
      ? 'The speaker is speaking Malayalam (may include occasional English words).'
      : params.languageMode === 'en'
        ? 'The speaker is speaking English.'
        : params.languageMode === 'mixed'
          ? 'The speaker is speaking mixed Malayalam and English (code-switching).'
          : 'Automatically detect whether the speech is Malayalam, English, or mixed Malayalam-English.';

  const contextLine =
    params.previousContext && params.previousContext.trim()
      ? `Recent previous words (context ONLY — DO NOT repeat these words in your output): "${params.previousContext.trim().slice(-160)}"`
      : '';

  const chunkPrompt = [
    'Transcribe ONLY the newly spoken words in this short audio clip verbatim.',
    hintInstruction,
    contextLine,
    'STRICT RULES:',
    '1. Write all Malayalam words strictly in Malayalam Unicode script (മലയാളം, U+0D00–U+0D7F). NEVER transliterate Malayalam into English letters.',
    '2. Write all English words in standard English letters.',
    '3. NEVER output Hindi (Devanagari), Gurmukhi, Tamil, Kannada, Telugu, Arabic, or any unrelated script.',
    '4. Output ONLY the newly spoken words from this clip without quotes, timestamps, labels, or commentary.',
    '5. If the audio clip contains only silence, breathing, or background noise with no clear speech, output exactly [SILENCE].',
  ]
    .filter(Boolean)
    .join('\n');

  const response = await executeQueuedTranscription(async () => {
    return ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: normalizedMime,
              data: params.audioBuffer.toString('base64'),
            },
          },
          { text: chunkPrompt },
        ],
      },
    });
  });

  let text = (response.text ?? '')
    .replace(/^```(?:text|markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!text || text === '[SILENCE]' || /^\[silence\]$/i.test(text)) {
    return { text: '', empty: true, detectedLanguage: 'english' };
  }

  text = text.replace(/\[SILENCE\]/gi, '').trim();
  if (!text) {
    return { text: '', empty: true, detectedLanguage: 'english' };
  }

  const hasMalayalam = /[\u0D00-\u0D7F]/.test(text);
  const hasLatin = /[A-Za-z]/.test(text);
  const detectedLanguage: 'malayalam' | 'english' | 'mixed' =
    hasMalayalam && hasLatin ? 'mixed' : hasMalayalam ? 'malayalam' : 'english';

  return {
    text,
    empty: false,
    detectedLanguage,
  };
}

export interface GeneratedCorrection {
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
}

export async function generateProofreadCorrections(
  originalText: string,
  languageMode: string,
  options: { mode?: 'live' | 'full' } = {}
): Promise<GeneratedCorrection[]> {
  const response = await generateContentWithQuotaFallback({
    mode: options.mode ?? 'full',
    buildRequest: (model) => ({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Language context: ${languageMode}\n\nTranscript to proofread:\n"""\n${originalText}\n"""`,
            },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction: `You are a meticulous bilingual Malayalam and English copy-editor.
CRITICAL RULES — READ CAREFULLY:
1. NEVER rewrite, paraphrase, summarize, shorten, expand, or replace whole sentences.
2. NEVER change the speaker's original meaning, tone, vocabulary, first-person perspective ("ഞാൻ", "എനിക്ക്", "I", "my", "we"), or language (keep Malayalam in Malayalam script, English in English, and preserve mixed Malayalam-English sentences naturally).
3. NEVER translate Malayalam to English or English to Malayalam.
4. ONLY suggest targeted, minimal corrections for:
   - malayalam_spelling: clear Malayalam Unicode spelling, chillu, sandhi, or vowel-sign typos and grammar agreement
   - english_spelling: clear English spelling typos
   - grammar: minimal grammatical agreement or tense fix without rewording or changing point of view
   - punctuation: missing commas, periods, question marks, or quotation marks
   - paragraph: splitting long walls of text into clean meaningful paragraphs at sentence/topic boundaries (use "\\n\\n" in suggestedSnippet)
   - spacing: missing or extra spaces between words or punctuation
   - alignment: line break or spacing alignment cleanup
   - uncertain_malayalam: if a Malayalam word looks garbled, ambiguous, or uncertain from transcription, DO NOT GUESS a replacement. Set category="uncertain_malayalam", isUncertain=true, originalSnippet=exact word/phrase, suggestedSnippet=exact same word/phrase, and explain the uncertainty in reason.
5. Every "originalSnippet" MUST be an EXACT, character-for-character substring from the provided transcript so it can be matched programmatically. Keep snippets short (1 to 8 words).
6. Return an empty array [] if no corrections are needed.`,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              category: {
                type: Type.STRING,
                description:
                  'One of: malayalam_spelling, english_spelling, grammar, punctuation, paragraph, spacing, alignment, uncertain_malayalam',
              },
              originalSnippet: {
                type: Type.STRING,
                description: 'Exact substring from the transcript.',
              },
              suggestedSnippet: {
                type: Type.STRING,
                description: 'Minimal corrected replacement (or identical if uncertain).',
              },
              reason: {
                type: Type.STRING,
                description: 'Concise explanation of the correction or flag.',
              },
              isUncertain: {
                type: Type.BOOLEAN,
                description: 'True if flagging an uncertain Malayalam word instead of guessing.',
              },
            },
            required: ['category', 'originalSnippet', 'suggestedSnippet', 'reason', 'isUncertain'],
          },
        },
      },
    }),
  });

  const rawJson = (response.text ?? '[]').trim();
  let parsed: GeneratedCorrection[] = [];
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  const validCategories = new Set([
    'malayalam_spelling',
    'english_spelling',
    'grammar',
    'punctuation',
    'paragraph',
    'spacing',
    'alignment',
    'uncertain_malayalam',
  ]);

  // Verify each snippet actually exists verbatim in originalText
  return parsed.filter((item) => {
    if (!item || typeof item.originalSnippet !== 'string' || !item.originalSnippet.trim()) {
      return false;
    }
    if (!originalText.includes(item.originalSnippet)) {
      return false;
    }
    if (!validCategories.has(item.category)) {
      item.category = item.isUncertain ? 'uncertain_malayalam' : 'grammar';
    }
    return true;
  });
}

export interface ProfessionalScriptResult {
  detectedFormat: ScriptFormatType;
  formattedText: string;
  blocks: FormattedScriptBlock[];
}

async function formatScriptChunk(params: {
  chunkText: string;
  languageMode: string;
  platformFormat?: string;
  mode?: 'live' | 'full';
  preferredFormatHint?: ScriptFormatType;
}): Promise<ProfessionalScriptResult> {
  const response = await generateContentWithQuotaFallback({
    mode: params.mode ?? 'full',
    buildRequest: (model) => ({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Language context: ${params.languageMode}\nPlatform hint (only use if content itself is a video/promo/educational script): ${params.platformFormat || 'auto'}${params.preferredFormatHint ? `\nContinuation format hint from previous section: ${params.preferredFormatHint}` : ''}\n\nScript text to format:\n"""\n${params.chunkText}\n"""`,
            },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction: `You are a senior Malayalam & English script editor and formatter.
Organize the user's spoken or typed text into clean, professional script blocks.

1. AUTOMATIC FORMAT SELECTION (CRITICAL — NEVER force normal speech into screenplay format):
   - "narration": Normal personal speech, storytelling, reflections, or monologue -> Use clean, well-grouped "paragraph" blocks (2-4 related sentences per paragraph). Do NOT add fake scene headings, locations, times, or character names.
   - "dialogue": When the speaker clearly narrates or quotes character conversations -> Use "paragraph" for narration and "character_dialogue" for spoken character lines on separate blocks. ONLY set "speaker" when a character name/role is explicitly stated or clearly identified by the text. NEVER invent speaker names or convert ordinary narration into dialogue.
   - "video_script": When content is clearly structured as a video script with scenes/segments -> Use "scene_heading", "voice_over", "character_dialogue", and "action" (only when action is actually described). Set "location" and "timeOfDay" ONLY if explicitly mentioned or clearly supported by the text (otherwise "").
   - "educational": Lectures, lessons, step-by-step tutorials -> Use concise "heading" blocks at topic shifts and clean "paragraph" blocks.
   - "promotional": Ads, product pitches, announcements -> Use clear "heading", "voice_over"/"paragraph", and call-to-action sections.

2. STRICT FIRST-PERSON, MEANING & UNICODE PRESERVATION:
   - Preserve the speaker's exact point of view and intended message. Example: "ഞാൻ അവിടെ പോയി" MUST remain "ഞാൻ അവിടെ പോയി". "I went to the studio" MUST remain "I went to the studio".
   - NEVER change first-person speech ("ഞാൻ", "എനിക്ക്", "നമ്മൾ", "I", "we") into third-person ("he", "she", "അവൻ", "അവൾ").
   - NEVER invent facts, characters, locations, times, or thoughts not present in the source text.
   - Keep Malayalam strictly in Malayalam Unicode (മലയാളം, U+0D00–U+0D7F) and English words in standard English letters. NEVER translate Malayalam into English or any other language unless explicitly asked.

3. GRAMMAR, PUNCTUATION & FLOW:
   - Improve grammar, punctuation (periods, commas, question marks, quotation marks), sentence flow, and clean paragraph spacing while keeping mixed Malayalam-English sentences completely natural.
   - Preserve all substantive sentences from the input without dropping content.`,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            detectedFormat: {
              type: Type.STRING,
              description:
                'One of: narration, dialogue, video_script, educational, promotional',
            },
            blocks: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: {
                    type: Type.STRING,
                    description:
                      'One of: heading, scene_heading, paragraph, character_dialogue, voice_over, action',
                  },
                  speaker: {
                    type: Type.STRING,
                    description:
                      'Explicitly stated speaker/character name only, otherwise empty string.',
                  },
                  location: {
                    type: Type.STRING,
                    description:
                      'Only for scene_heading when explicitly mentioned/supported, otherwise empty string.',
                  },
                  timeOfDay: {
                    type: Type.STRING,
                    description:
                      'Only for scene_heading when explicitly mentioned/supported, otherwise empty string.',
                  },
                  text: {
                    type: Type.STRING,
                    description:
                      'The corrected, properly punctuated text for this block in the original language and perspective.',
                  },
                },
                required: ['type', 'text'],
              },
            },
          },
          required: ['detectedFormat', 'blocks'],
        },
      },
    }),
  });

  const finishReason = response.candidates?.[0]?.finishReason;
  if (
    finishReason === 'SAFETY' ||
    finishReason === 'RECITATION' ||
    finishReason === 'PROHIBITED_CONTENT'
  ) {
    throw new GeminiApiError(
      422,
      'CONTENT_BLOCKED',
      `Formatting could not proceed because the AI safety filter stopped output (${finishReason}).`
    );
  }

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new GeminiApiError(
      502,
      'EMPTY_AI_RESPONSE',
      'AI formatting service returned an empty response. Please try again.'
    );
  }

  const cleanedJsonText = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  let parsed: {
    detectedFormat?: string;
    blocks?: FormattedScriptBlock[];
  };
  try {
    parsed = JSON.parse(cleanedJsonText);
  } catch (parseErr) {
    throw new GeminiApiError(
      502,
      'INVALID_AI_RESPONSE',
      `AI returned malformed formatting output (${parseErr instanceof Error ? parseErr.message : 'invalid JSON'}). Please try again.`
    );
  }

  const validFormats = new Set<ScriptFormatType>([
    'narration',
    'dialogue',
    'video_script',
    'educational',
    'promotional',
  ]);
  const validBlockTypes = new Set([
    'heading',
    'scene_heading',
    'paragraph',
    'character_dialogue',
    'voice_over',
    'action',
  ]);

  const detectedFormat: ScriptFormatType = validFormats.has(
    parsed.detectedFormat as ScriptFormatType
  )
    ? (parsed.detectedFormat as ScriptFormatType)
    : params.preferredFormatHint || 'narration';

  const blocks: FormattedScriptBlock[] = Array.isArray(parsed.blocks)
    ? parsed.blocks
        .filter((b) => b && typeof b.text === 'string' && b.text.trim())
        .map((b) => ({
          type: validBlockTypes.has(b.type) ? b.type : 'paragraph',
          speaker: typeof b.speaker === 'string' ? b.speaker.trim() : '',
          location: typeof b.location === 'string' ? b.location.trim() : '',
          timeOfDay: typeof b.timeOfDay === 'string' ? b.timeOfDay.trim() : '',
          text: b.text.trim(),
        }))
    : [];

  if (blocks.length === 0) {
    throw new GeminiApiError(
      502,
      'EMPTY_AI_BLOCKS',
      'AI formatting response did not include any formatted script blocks. Please try again.'
    );
  }

  const rendered = formatBlocksToScriptText(blocks, detectedFormat);
  if (!rendered) {
    throw new GeminiApiError(
      502,
      'EMPTY_FORMATTED_OUTPUT',
      'Formatted script output was empty. Please try again.'
    );
  }

  if (hasFirstPersonShiftViolation(params.chunkText, rendered)) {
    const safeParagraphs = organizeIntoCleanParagraphs(params.chunkText);
    return {
      detectedFormat: 'narration',
      formattedText: safeParagraphs,
      blocks: [{ type: 'paragraph', text: safeParagraphs }],
    };
  }

  return {
    detectedFormat,
    formattedText: rendered,
    blocks,
  };
}

export async function formatProfessionalScript(params: {
  text: string;
  languageMode: string;
  platformFormat?: string;
  mode?: 'live' | 'full';
}): Promise<ProfessionalScriptResult> {
  const cleanInput = (params.text || '').trim();
  if (!cleanInput) {
    return {
      detectedFormat: 'narration',
      formattedText: '',
      blocks: [],
    };
  }

  const chunks = splitTextIntoFormattingChunks(cleanInput, 3200);
  if (chunks.length <= 1) {
    return formatScriptChunk({
      chunkText: cleanInput,
      languageMode: params.languageMode,
      platformFormat: params.platformFormat,
      mode: params.mode,
    });
  }

  let primaryFormat: ScriptFormatType = 'narration';
  const combinedBlocks: FormattedScriptBlock[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunkRes = await formatScriptChunk({
      chunkText: chunks[i],
      languageMode: params.languageMode,
      platformFormat: params.platformFormat,
      mode: params.mode,
      preferredFormatHint: i === 0 ? undefined : primaryFormat,
    });
    if (i === 0) {
      primaryFormat = chunkRes.detectedFormat;
    }
    combinedBlocks.push(...chunkRes.blocks);
  }

  const formattedText = normalizeFormattedScriptSpacing(
    formatBlocksToScriptText(combinedBlocks, primaryFormat)
  );

  return {
    detectedFormat: primaryFormat,
    formattedText,
    blocks: combinedBlocks,
  };
}

export interface GeneratedScene {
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
}

const PLATFORM_GUIDANCE: Record<string, string> = {
  instagram_reels:
    'Instagram Reels (9:16 vertical, fast 2-3s opening hook, dynamic cuts, crisp on-screen captions)',
  youtube_shorts:
    'YouTube Shorts (9:16 vertical, under 60s total pacing, punchy visual hook, loop-friendly ending)',
  youtube_video:
    'YouTube Video (16:9 horizontal, structured intro/body/CTA chapters, supporting B-roll & lower thirds)',
  facebook_video:
    'Facebook Video (feed-friendly hook with strong on-screen text for muted autoplay)',
  educational_video:
    'Educational Video (clear concept breakdown, diagrams/slides/callouts, steady narration pacing)',
  promotional_video:
    'Promotional Video (problem-solution structure, product shots, clear call-to-action)',
};

export async function generateScenesFromScript(
  scriptText: string,
  platformFormat: string
): Promise<GeneratedScene[]> {
  const platformDescription =
    PLATFORM_GUIDANCE[platformFormat] || PLATFORM_GUIDANCE.youtube_video;

  const response = await generateContentWithQuotaFallback({
    mode: 'full',
    buildRequest: (model) => ({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Target Platform Format: ${platformDescription}\n\nScript to organize into scenes:\n"""\n${scriptText}\n"""`,
            },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction: `You are a video director and script supervisor fluent in Malayalam and English.
Segment the provided script into sequential production scenes (Scene 1, Scene 2, Scene 3, ...).
CRITICAL RULES:
1. NEVER rewrite, paraphrase, translate, or alter the spoken words or first-person perspective in "originalDialogue". Every word from the script must appear verbatim across the scenes in exact chronological order.
2. Use existing paragraphs, topic shifts, and natural content transitions to decide scene boundaries.
3. NEVER invent locations, times of day, or fictional characters. Set "location" and "timeOfDay" to "" unless explicitly mentioned or clearly supported by the spoken text.
4. For each scene, provide:
   - sceneNumber (1, 2, 3...)
   - title (short 2-5 word scene heading)
   - location (explicitly mentioned/supported location or "")
   - timeOfDay (explicitly mentioned/supported time like Morning/Night or "")
   - originalDialogue (the exact verbatim portion of the script for this scene)
   - voiceOver (pacing, tone, and delivery note for the narrator/talent, referencing the original language)
   - visualSuggestion (camera framing, B-roll, or visual direction tailored to the target platform)
   - onScreenText (concise lower-third, title card, or highlighted subtitle cue)
   - sceneDescription (brief production overview of what happens in this scene)
   - platformNotes (specific adaptation tip for the target platform without altering the spoken script)
   - durationEstimateSeconds (integer estimate based on reading pace)`,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              sceneNumber: { type: Type.INTEGER },
              title: { type: Type.STRING },
              location: { type: Type.STRING },
              timeOfDay: { type: Type.STRING },
              originalDialogue: { type: Type.STRING },
              voiceOver: { type: Type.STRING },
              visualSuggestion: { type: Type.STRING },
              onScreenText: { type: Type.STRING },
              sceneDescription: { type: Type.STRING },
              platformNotes: { type: Type.STRING },
              durationEstimateSeconds: { type: Type.INTEGER },
            },
            required: [
              'sceneNumber',
              'title',
              'location',
              'timeOfDay',
              'originalDialogue',
              'voiceOver',
              'visualSuggestion',
              'onScreenText',
              'sceneDescription',
              'platformNotes',
              'durationEstimateSeconds',
            ],
          },
        },
      },
    }),
  });

  const rawJson = (response.text ?? '[]').trim();
  let parsed: GeneratedScene[] = [];
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return [
      {
        sceneNumber: 1,
        title: 'Scene 1',
        location: '',
        timeOfDay: '',
        originalDialogue: scriptText,
        voiceOver: 'Natural conversational delivery',
        visualSuggestion: 'Medium shot of presenter',
        onScreenText: '',
        sceneDescription: 'Full script presentation',
        platformNotes: platformDescription,
        durationEstimateSeconds: Math.max(10, Math.round(countWords(scriptText) / 2.2)),
      },
    ];
  }

  return parsed.map((scene, index) => ({
    sceneNumber: index + 1,
    title: scene.title?.trim() || `Scene ${index + 1}`,
    location: scene.location?.trim() || '',
    timeOfDay: scene.timeOfDay?.trim() || '',
    originalDialogue: scene.originalDialogue?.trim() || '',
    voiceOver: scene.voiceOver?.trim() || '',
    visualSuggestion: scene.visualSuggestion?.trim() || '',
    onScreenText: scene.onScreenText?.trim() || '',
    sceneDescription: scene.sceneDescription?.trim() || '',
    platformNotes: scene.platformNotes?.trim() || '',
    durationEstimateSeconds:
      typeof scene.durationEstimateSeconds === 'number' && scene.durationEstimateSeconds > 0
        ? Math.round(scene.durationEstimateSeconds)
        : 15,
  }));
}

export interface ManglishTransliterationResult {
  convertedText: string;
  changed: boolean;
}

export async function transliterateManglishToMalayalam(params: {
  text: string;
  languageMode?: string;
  force?: boolean;
}): Promise<ManglishTransliterationResult> {
  const original = params.text ?? '';
  if (!original.trim()) {
    return { convertedText: original, changed: false };
  }

  const languageMode = params.languageMode || 'auto';
  if (!params.force && !hasLikelyManglish(original, languageMode)) {
    return { convertedText: original, changed: false };
  }

  try {
    const response = await generateContentWithQuotaFallback({
      mode: 'live',
      buildRequest: (model) => ({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Language mode: ${languageMode}\n\nConvert ONLY Manglish (Malayalam written in English letters) to Malayalam Unicode script in this text:\n<<<TEXT>>>\n${original}\n<<<END>>>`,
              },
            ],
          },
        ],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: `You are an expert Malayalam phonetic transliterator (Manglish to Malayalam Unicode U+0D00–U+0D7F).

CRITICAL RULES:
1. Convert Malayalam words typed in Latin/English letters (Manglish) into natural, accurate Malayalam Unicode script:
   - "ente peru Sana" -> "എന്റെ പേര് സന"
   - "sughamano" -> "സുഖമാണോ"
   - "njan innu varum" -> "ഞാൻ ഇന്ന് വരും"
   - "njan innu YouTube video upload cheyyum" -> "ഞാൻ ഇന്ന് YouTube video upload ചെയ്യും"
2. When a person's name or place appears inside a Manglish/Malayalam sentence (like "ente peru Sana"), transliterate the name naturally into Malayalam ("എന്റെ പേര് സന").
3. STRICTLY PRESERVE genuine English words and technical/platform terms (such as "YouTube", "video", "upload", "camera", "studio", "script", "podcast", "Instagram", "Reels") in their original English letters when writing mixed Malayalam-English (code-switched) sentences.
4. DO NOT convert normal English sentences (like "Today we are shooting a video." or "Hello everyone, welcome back to my channel.") into Malayalam. Return pure English sentences completely unchanged.
5. Keep any existing Malayalam Unicode text, line breaks, paragraph spacing, punctuation, numbers, URLs, and emails completely intact.
6. NEVER summarize, rewrite, translate English words to Malayalam, or drop/erase any part of the user's text.
7. Output ONLY the converted text (without <<<TEXT>>> markers, markdown fences, or explanations).`,
        },
      }),
    });

    let converted = (response.text ?? '')
      .replace(/^```(?:text|markdown)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .replace(/^<<<TEXT>>>\n?/, '')
      .replace(/\n?<<<END>>>$/, '');

    // Preserve trailing whitespace/newline from original typing buffer
    const trailingWsMatch = original.match(/(\s+)$/);
    if (trailingWsMatch && !converted.endsWith(trailingWsMatch[1])) {
      converted = converted.replace(/\s+$/, '') + trailingWsMatch[1];
    }

    if (!converted.trim()) {
      const fb = fallbackManglishToMalayalam(original);
      return { convertedText: fb, changed: fb !== original };
    }

    return {
      convertedText: converted,
      changed: converted !== original,
    };
  } catch (err) {
    const fb = fallbackManglishToMalayalam(original);
    if (fb !== original) {
      return { convertedText: fb, changed: true };
    }
    throw classifyGeminiFailure(err);
  }
}
