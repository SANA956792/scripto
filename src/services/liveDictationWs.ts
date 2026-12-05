import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import crypto from 'node:crypto';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { TranscriptSegment } from '../db/schema.ts';
import {
  appendLiveParagraphChunk,
  organizeIntoCleanParagraphs,
  ScriptFormatType,
} from '../utils/scriptFormatter.ts';
import {
  extractRetrySeconds,
  formatProfessionalScript,
  GeminiQuotaError,
  generateProofreadCorrections,
} from './geminiService.ts';

function getLiveGeminiClient(apiVersion: 'v1beta' | 'v1alpha' = 'v1beta'): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'AI live transcription is not configured. Please add GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function detectScriptLanguage(text: string): 'malayalam' | 'english' | 'mixed' {
  const hasMalayalam = /[\u0D00-\u0D7F]/.test(text);
  const hasLatin = /[A-Za-z]/.test(text);
  if (hasMalayalam && hasLatin) return 'mixed';
  if (hasMalayalam) return 'malayalam';
  return 'english';
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function appendSpokenText(existing: string, incoming: string): string {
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

interface ClientStartPayload {
  type: 'start';
  languageMode?: string;
  platformFormat?: string;
  originalText?: string;
  finalText?: string;
  formattedText?: string;
  scriptFormatType?: ScriptFormatType;
  segments?: TranscriptSegment[];
  existingCorrectionKeys?: string[];
}

export function attachLiveDictationWebSocket(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(
        request.url || '/',
        `http://${request.headers.host || 'localhost'}`
      );
      if (url.pathname !== '/ws/dictation') {
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket) => {
    let isStarted = false;
    let isStarting = false;
    let isClosing = false;
    let activePlatformFormat = 'youtube_video';
    let currentOriginalText = '';
    let currentFinalText = '';
    let currentFormattedText = '';
    let currentScriptFormatType: ScriptFormatType = 'narration';
    let currentSegments: TranscriptSegment[] = [];
    let existingSnippetKeys = new Set<string>();
    let sentenceBuffer = '';
    let lastFinalChunkAt = 0;
    let turnCompletedSinceLastChunk = false;
    let lastFormattedWordCount = 0;
    let lastFormatExecutedAt = 0;
    let aiQuotaPausedUntil = 0;
    let quotaNoticeSent = false;
    let proofreadChain = Promise.resolve();
    let formatChain = Promise.resolve();
    let liveSession: Awaited<
      ReturnType<GoogleGenAI['live']['connect']>
    > | null = null;

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const startTimer = setTimeout(() => {
      if (!isStarted && !isStarting) {
        sendJson({
          type: 'error',
          code: 'START_TIMEOUT',
          message: 'Live dictation session setup timed out. Please try again.',
        });
        clientWs.close(4002, 'Start timeout');
      }
    }, 15000);

    const handleLiveAiQuotaPause = (err: GeminiQuotaError) => {
      const pauseMs = Math.min(
        (err.retryAfterSeconds ?? 120) * 1000,
        15 * 60 * 1000
      );
      aiQuotaPausedUntil = Date.now() + pauseMs;
      if (!quotaNoticeSent) {
        quotaNoticeSent = true;
        sendJson({
          type: 'ai_notice',
          code: 'QUOTA_EXCEEDED',
          message: err.message,
        });
      }
      console.warn('Live AI proofreading/formatting paused due to quota:', err.message);
    };

    const queueProofread = (segmentChunk: string, languageHint: string) => {
      const trimmed = segmentChunk.trim();
      if (!trimmed || countWords(trimmed) < 3) return;
      if (Date.now() < aiQuotaPausedUntil) return;

      proofreadChain = proofreadChain.then(async () => {
        if (isClosing || Date.now() < aiQuotaPausedUntil) {
          return;
        }
        try {
          const suggestions = await generateProofreadCorrections(
            trimmed,
            languageHint,
            { mode: 'live' }
          );
          if (!suggestions || suggestions.length === 0) return;

          const uniqueNew = suggestions.filter((s) => {
            const key = `${s.originalSnippet}:::${s.suggestedSnippet}`;
            if (existingSnippetKeys.has(key)) return false;
            if (!currentOriginalText.includes(s.originalSnippet)) return false;
            existingSnippetKeys.add(key);
            return true;
          });

          if (uniqueNew.length === 0) return;

          const nowIso = new Date().toISOString();
          sendJson({
            type: 'corrections',
            corrections: uniqueNew.map((s) => ({
              id: crypto.randomUUID(),
              category: s.category,
              originalSnippet: s.originalSnippet,
              suggestedSnippet: s.suggestedSnippet,
              reason: s.reason,
              isUncertain: s.isUncertain,
              status: 'pending',
              createdAt: nowIso,
              updatedAt: nowIso,
            })),
          });
        } catch (err) {
          if (err instanceof GeminiQuotaError) {
            handleLiveAiQuotaPause(err);
          } else {
            console.error('Live sentence proofreading error:', err);
          }
        }
      });
    };

    const queueLiveFormat = (force = false) => {
      if (Date.now() < aiQuotaPausedUntil) return;
      const snapshotText = currentFinalText.trim();
      const totalWords = countWords(snapshotText);
      const newWords = totalWords - lastFormattedWordCount;
      const now = Date.now();
      if (!snapshotText || totalWords < 12) return;
      if (!force && (newWords < 28 || now - lastFormatExecutedAt < 12_000)) {
        return;
      }
      if (force && newWords < 8) return;
      lastFormattedWordCount = totalWords;
      lastFormatExecutedAt = now;

      formatChain = formatChain.then(async () => {
        if (isClosing || Date.now() < aiQuotaPausedUntil) {
          return;
        }
        try {
          const result = await formatProfessionalScript({
            text: snapshotText,
            languageMode: detectScriptLanguage(snapshotText),
            platformFormat: activePlatformFormat,
            mode: 'live',
          });

          let nextFormatted = result.formattedText;
          if (
            currentFinalText.startsWith(snapshotText) &&
            currentFinalText.length > snapshotText.length
          ) {
            const trailingTail = currentFinalText.slice(snapshotText.length).trim();
            if (trailingTail) {
              nextFormatted = appendLiveParagraphChunk(nextFormatted, trailingTail);
            }
          }

          currentFormattedText = nextFormatted;
          currentScriptFormatType = result.detectedFormat;

          sendJson({
            type: 'formatted_update',
            formattedText: currentFormattedText,
            scriptFormatType: currentScriptFormatType,
          });
        } catch (err) {
          if (err instanceof GeminiQuotaError) {
            handleLiveAiQuotaPause(err);
          } else {
            console.error('Live script formatting error:', err);
          }
        }
      });
    };

    const handleFinalizedTranscriptChunk = (chunkText: string) => {
      const cleaned = chunkText.trim();
      if (!cleaned) return;

      const now = Date.now();
      const pauseMs = lastFinalChunkAt > 0 ? now - lastFinalChunkAt : 0;
      lastFinalChunkAt = now;

      currentOriginalText = appendSpokenText(currentOriginalText, cleaned);
      currentFinalText = appendLiveParagraphChunk(currentFinalText, cleaned, {
        pauseMs,
        turnComplete: turnCompletedSinceLastChunk,
      });
      currentFormattedText = appendLiveParagraphChunk(
        currentFormattedText,
        cleaned,
        {
          pauseMs,
          turnComplete: turnCompletedSinceLastChunk,
        }
      );
      turnCompletedSinceLastChunk = false;

      const detectedLanguage = detectScriptLanguage(currentOriginalText);
      const wordCount = countWords(currentOriginalText);
      const segment: TranscriptSegment = {
        index: currentSegments.length + 1,
        language: detectScriptLanguage(cleaned),
        text: cleaned,
      };
      currentSegments = [...currentSegments, segment];

      sendJson({
        type: 'final',
        text: cleaned,
        originalText: currentOriginalText,
        finalText: currentFinalText,
        formattedText: currentFormattedText,
        scriptFormatType: currentScriptFormatType,
        detectedLanguage,
        wordCount,
        segment,
      });

      sentenceBuffer = appendSpokenText(sentenceBuffer, cleaned);
      const bufferWords = countWords(sentenceBuffer);
      const hasSentenceEnd = /[.?!\u0964\n]$/.test(sentenceBuffer);

      if ((hasSentenceEnd && bufferWords >= 10) || bufferWords >= 28) {
        const chunkToCheck = sentenceBuffer;
        sentenceBuffer = '';
        queueProofread(chunkToCheck, detectedLanguage);
        if (hasSentenceEnd) {
          queueLiveFormat(false);
        }
      }
    };

    const cleanup = () => {
      if (isClosing) return;
      isClosing = true;
      clearTimeout(startTimer);
      if (sentenceBuffer.trim()) {
        const remaining = sentenceBuffer;
        sentenceBuffer = '';
        queueProofread(remaining, detectScriptLanguage(currentOriginalText));
      }
      if (countWords(currentFinalText) >= 8) {
        queueLiveFormat(true);
      }
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore close errors
        }
        liveSession = null;
      }
    };

    clientWs.on('message', async (rawData) => {
      if (isClosing) return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawData.toString());
      } catch {
        return;
      }

      if (!isStarted) {
        if (isStarting) {
          if (parsed.type === 'stop') {
            cleanup();
            clientWs.close(1000, 'Dictation stopped');
          }
          return;
        }

        if (parsed.type !== 'start') {
          sendJson({
            type: 'error',
            code: 'INVALID_START',
            message: 'Expected a start control message to initialize live dictation.',
          });
          clientWs.close(4002, 'Invalid start');
          return;
        }

        isStarting = true;
        try {
          const payload = parsed as unknown as ClientStartPayload;
          activePlatformFormat =
            typeof payload.platformFormat === 'string' &&
            [
              'instagram_reels',
              'youtube_video',
              'youtube_shorts',
              'facebook_video',
              'educational_video',
              'promotional_video',
            ].includes(payload.platformFormat)
              ? payload.platformFormat
              : 'youtube_video';

          currentOriginalText =
            typeof payload.originalText === 'string' ? payload.originalText : '';
          currentFinalText =
            typeof payload.finalText === 'string' ? payload.finalText : '';
          currentFormattedText =
            typeof payload.formattedText === 'string' && payload.formattedText.trim()
              ? payload.formattedText
              : organizeIntoCleanParagraphs(currentFinalText);
          currentScriptFormatType =
            typeof payload.scriptFormatType === 'string' &&
            ['narration', 'dialogue', 'video_script', 'educational', 'promotional'].includes(
              payload.scriptFormatType
            )
              ? payload.scriptFormatType
              : 'narration';
          lastFormattedWordCount = countWords(currentFinalText);
          currentSegments = Array.isArray(payload.segments) ? payload.segments : [];
          existingSnippetKeys = new Set(
            Array.isArray(payload.existingCorrectionKeys)
              ? payload.existingCorrectionKeys.filter(
                  (k): k is string => typeof k === 'string'
                )
              : []
          );

          const liveLanguageCodes =
            payload.languageMode === 'ml'
              ? ['ml-IN']
              : payload.languageMode === 'en'
                ? ['en-US']
                : payload.languageMode === 'mixed'
                  ? ['ml-IN', 'en-US']
                  : [];

          const connectWithVersion = async (version: 'v1beta' | 'v1alpha') => {
            const ai = getLiveGeminiClient(version);
            let sessionEstablished = false;
            const session = await ai.live.connect({
              model: 'gemini-3.5-transcribe-live',
              config: {
                responseModalities: [Modality.TEXT],
                inputAudioTranscription: {
                  languageCodes: liveLanguageCodes,
                },
              },
              callbacks: {
                onmessage: (message: LiveServerMessage) => {
                  const content = message.serverContent;
                  if (content?.interimInputTranscription?.text) {
                    sendJson({
                      type: 'interim',
                      text: content.interimInputTranscription.text,
                    });
                  }
                  if (content?.inputTranscription?.text) {
                    handleFinalizedTranscriptChunk(
                      content.inputTranscription.text
                    );
                  }
                  if (content?.turnComplete) {
                    turnCompletedSinceLastChunk = true;
                    if (sentenceBuffer.trim()) {
                      const remaining = sentenceBuffer;
                      sentenceBuffer = '';
                      queueProofread(
                        remaining,
                        detectScriptLanguage(currentOriginalText)
                      );
                    }
                    queueLiveFormat(true);
                    sendJson({ type: 'turn_complete' });
                  }
                },
                onerror: (err: unknown) => {
                  console.error(`Gemini Live (${version}) transcription error:`, err);
                  const errMsg =
                    err instanceof Error ? err.message : String(err ?? '');
                  const isQuota =
                    errMsg.includes('RESOURCE_EXHAUSTED') ||
                    errMsg.includes('429') ||
                    errMsg.toLowerCase().includes('quota');
                  if (isQuota) {
                    const retryAfterSeconds = extractRetrySeconds(err) ?? 30;
                    sendJson({
                      type: 'error',
                      code: 'RESOURCE_EXHAUSTED',
                      retryAfterSeconds,
                      message: `Gemini live transcription quota reached. Please wait about ${retryAfterSeconds}s before retrying.`,
                    });
                    return;
                  }
                  if (sessionEstablished && !isClosing) {
                    sendJson({
                      type: 'upstream_error',
                      message:
                        'Live transcription stream encountered an interruption. Reconnecting...',
                    });
                  }
                },
                onclose: () => {
                  if (sessionEstablished && !isClosing) {
                    sendJson({
                      type: 'upstream_closed',
                      message: 'Live transcription session closed.',
                    });
                  }
                },
              },
            });
            sessionEstablished = true;
            return session;
          };

          try {
            liveSession = await connectWithVersion('v1beta');
          } catch (v1betaErr) {
            console.warn(
              'Gemini Live v1beta setup failed, retrying on v1alpha:',
              v1betaErr instanceof Error ? v1betaErr.message : v1betaErr
            );
            liveSession = await connectWithVersion('v1alpha');
          }

          if (isClosing) {
            try {
              liveSession.close();
            } catch {
              // Ignore
            }
            liveSession = null;
            return;
          }

          isStarted = true;
          clearTimeout(startTimer);
          sendJson({
            type: 'ready',
            formattedText: currentFormattedText,
            scriptFormatType: currentScriptFormatType,
          });
        } catch (err: unknown) {
          console.error('WebSocket live dictation connect failure:', err);
          const rawMessage =
            err instanceof Error
              ? err.message
              : 'Unable to start live dictation session.';
          const isConfigErr = rawMessage.includes('GEMINI_API_KEY');
          const isQuotaErr =
            rawMessage.includes('RESOURCE_EXHAUSTED') ||
            rawMessage.includes('429') ||
            rawMessage.toLowerCase().includes('quota');
          const retryAfterSeconds = isQuotaErr
            ? extractRetrySeconds(err) ?? 30
            : undefined;
          sendJson({
            type: 'error',
            code: isConfigErr
              ? 'AI_UNCONFIGURED'
              : isQuotaErr
                ? 'RESOURCE_EXHAUSTED'
                : 'UPSTREAM_CONNECT_FAILED',
            retryAfterSeconds,
            message: isQuotaErr
              ? `Gemini free-tier transcription quota reached. Please wait about ${retryAfterSeconds}s and try again.`
              : rawMessage,
          });
          clientWs.close(4002, 'Connection failed');
        } finally {
          isStarting = false;
        }
        return;
      }

      if (parsed.type === 'audio' && typeof parsed.audio === 'string') {
        if (liveSession) {
          try {
            liveSession.sendRealtimeInput({
              audio: {
                data: parsed.audio,
                mimeType: 'audio/pcm;rate=16000',
              },
            });
          } catch (err) {
            console.error('Failed to forward audio frame:', err);
          }
        }
      } else if (parsed.type === 'sync_text') {
        if (typeof parsed.finalText === 'string') {
          currentFinalText = parsed.finalText;
        }
        if (typeof parsed.formattedText === 'string') {
          currentFormattedText = parsed.formattedText;
        }
        if (typeof parsed.originalText === 'string' && parsed.originalText.trim()) {
          currentOriginalText = parsed.originalText;
        }
        lastFormattedWordCount = countWords(currentFinalText);
      } else if (parsed.type === 'flush') {
        if (sentenceBuffer.trim()) {
          const remaining = sentenceBuffer;
          sentenceBuffer = '';
          queueProofread(remaining, detectScriptLanguage(currentOriginalText));
        }
        queueLiveFormat(true);
      } else if (parsed.type === 'stop') {
        cleanup();
        clientWs.close(1000, 'Dictation stopped');
      }
    });

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);
  });
}
