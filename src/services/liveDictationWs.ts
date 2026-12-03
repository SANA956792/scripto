import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { and, asc, desc, eq } from 'drizzle-orm';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { db } from '../db/index.ts';
import {
  corrections,
  projects,
  TranscriptSegment,
  transcripts,
} from '../db/schema.ts';
import { getOrCreateProfile } from '../db/users.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  appendLiveParagraphChunk,
  organizeIntoCleanParagraphs,
  ScriptFormatType,
} from '../utils/scriptFormatter.ts';
import {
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

function sanitizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    trimmed
  )
    ? trimmed
    : null;
}

interface ClientAuthPayload {
  type: 'auth';
  token: string;
  projectId?: string;
  title?: string;
  languageMode?: string;
  platformFormat?: string;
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
    let isAuthenticated = false;
    let isAuthenticating = false;
    let isClosing = false;
    let profileId = '';
    let activeProjectId = '';
    let activePlatformFormat = 'youtube_video';
    let activeTranscriptId = '';
    let currentOriginalText = '';
    let currentFinalText = '';
    let currentFormattedText = '';
    let currentScriptFormatType: ScriptFormatType = 'narration';
    let currentSegments: TranscriptSegment[] = [];
    let nextCorrectionOrderIndex = 0;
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
    let persistChain = Promise.resolve();
    let liveSession: Awaited<
      ReturnType<GoogleGenAI['live']['connect']>
    > | null = null;

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const authTimer = setTimeout(() => {
      if (!isAuthenticated) {
        sendJson({
          type: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Authentication timed out. Please try again.',
        });
        clientWs.close(4001, 'Auth timeout');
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
        if (!activeTranscriptId || !profileId || Date.now() < aiQuotaPausedUntil) {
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
            // Verify snippet exists verbatim in full originalText
            if (!currentOriginalText.includes(s.originalSnippet)) return false;
            existingSnippetKeys.add(key);
            return true;
          });

          if (uniqueNew.length === 0) return;

          const inserted = await db
            .insert(corrections)
            .values(
              uniqueNew.map((s) => ({
                userId: profileId,
                projectId: activeProjectId,
                transcriptId: activeTranscriptId,
                orderIndex: nextCorrectionOrderIndex++,
                category: s.category,
                originalSnippet: s.originalSnippet,
                suggestedSnippet: s.suggestedSnippet,
                reason: s.reason,
                isUncertain: s.isUncertain,
                status: 'pending',
              }))
            )
            .returning();

          sendJson({
            type: 'corrections',
            corrections: inserted,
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
        if (!activeTranscriptId || !profileId || Date.now() < aiQuotaPausedUntil) {
          return;
        }
        try {
          const result = await formatProfessionalScript({
            text: snapshotText,
            languageMode: detectScriptLanguage(snapshotText),
            platformFormat: activePlatformFormat,
            mode: 'live',
          });

          // Preserve any newly finalized words that arrived while AI formatting was running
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

          await db
            .update(transcripts)
            .set({
              formattedText: currentFormattedText,
              scriptFormatType: currentScriptFormatType,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(transcripts.id, activeTranscriptId),
                eq(transcripts.userId, profileId)
              )
            );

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

      persistChain = persistChain.then(async () => {
        if (!activeTranscriptId) return;
        try {
          await db
            .update(transcripts)
            .set({
              originalText: currentOriginalText,
              finalText: currentFinalText,
              formattedText: currentFormattedText,
              scriptFormatType: currentScriptFormatType,
              detectedLanguage,
              wordCount,
              segmentsJson: currentSegments,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(transcripts.id, activeTranscriptId),
                eq(transcripts.userId, profileId)
              )
            );
          await db
            .update(projects)
            .set({ updatedAt: new Date() })
            .where(eq(projects.id, activeProjectId));
        } catch (err) {
          console.error('Failed to persist live dictation chunk:', err);
        }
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
      clearTimeout(authTimer);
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

      if (!isAuthenticated) {
        if (isAuthenticating) {
          if (parsed.type === 'stop') {
            cleanup();
            clientWs.close(1000, 'Dictation stopped');
          }
          // Ignore audio/flush frames arriving while auth & Live session setup are still in flight
          return;
        }

        if (
          parsed.type !== 'auth' ||
          typeof parsed.token !== 'string' ||
          !parsed.token.trim()
        ) {
          sendJson({
            type: 'error',
            code: 'AUTH_REQUIRED',
            message: 'Authentication required. Please sign in to start live dictation.',
          });
          clientWs.close(4001, 'Unauthorized');
          return;
        }

        isAuthenticating = true;
        try {
          const authPayload = parsed as unknown as ClientAuthPayload;
          let decoded;
          try {
            decoded = await adminAuth.verifyIdToken(authPayload.token);
          } catch (tokenErr) {
            console.error('WebSocket ID token verification failed:', tokenErr);
            sendJson({
              type: 'error',
              code: 'AUTH_EXPIRED',
              message:
                'Your sign-in session expired or is invalid. Please sign in again.',
            });
            clientWs.close(4001, 'Invalid token');
            return;
          }

          const profile = await getOrCreateProfile(
            decoded.uid,
            decoded.email || '',
            typeof decoded.name === 'string' ? decoded.name : undefined,
            typeof decoded.picture === 'string' ? decoded.picture : undefined
          );
          profileId = profile.id;

          let projectId = sanitizeUuid(authPayload.projectId);
          if (projectId) {
            const [owned] = await db
              .select()
              .from(projects)
              .where(
                and(eq(projects.id, projectId), eq(projects.userId, profile.id))
              )
              .limit(1);
            if (!owned) {
              projectId = null;
            } else {
              activePlatformFormat = owned.platformFormat || 'youtube_video';
            }
          }

          if (!projectId) {
            const cleanTitle =
              typeof authPayload.title === 'string' && authPayload.title.trim()
                ? authPayload.title.trim().slice(0, 120)
                : `Live Dictation ${new Date().toLocaleDateString('en-IN')}`;
            const selectedPlatform =
              typeof authPayload.platformFormat === 'string' &&
              [
                'instagram_reels',
                'youtube_video',
                'youtube_shorts',
                'facebook_video',
                'educational_video',
                'promotional_video',
              ].includes(authPayload.platformFormat)
                ? authPayload.platformFormat
                : 'youtube_video';
            const [createdProj] = await db
              .insert(projects)
              .values({
                userId: profile.id,
                title: cleanTitle,
                languageMode:
                  typeof authPayload.languageMode === 'string' &&
                  ['auto', 'ml', 'en', 'mixed'].includes(authPayload.languageMode)
                    ? authPayload.languageMode
                    : 'auto',
                platformFormat: selectedPlatform,
                status: 'PENDING',
              })
              .returning();
            projectId = createdProj.id;
            activePlatformFormat = createdProj.platformFormat || selectedPlatform;
          }

          activeProjectId = projectId;

          const existingTranscripts = await db
            .select()
            .from(transcripts)
            .where(
              and(
                eq(transcripts.projectId, activeProjectId),
                eq(transcripts.userId, profile.id)
              )
            )
            .orderBy(desc(transcripts.createdAt))
            .limit(1);

          let transcriptRow = existingTranscripts[0];
          if (!transcriptRow) {
            const [createdTranscript] = await db
              .insert(transcripts)
              .values({
                userId: profile.id,
                projectId: activeProjectId,
                originalText: '',
                finalText: '',
                formattedText: '',
                scriptFormatType: 'narration',
                detectedLanguage: 'mixed',
                wordCount: 0,
                segmentsJson: [],
              })
              .returning();
            transcriptRow = createdTranscript;
          }

          activeTranscriptId = transcriptRow.id;
          currentOriginalText = transcriptRow.originalText || '';
          currentFinalText = transcriptRow.finalText || '';
          currentFormattedText =
            transcriptRow.formattedText ||
            organizeIntoCleanParagraphs(transcriptRow.finalText || '');
          currentScriptFormatType =
            (transcriptRow.scriptFormatType as ScriptFormatType) || 'narration';
          lastFormattedWordCount = countWords(currentFinalText);
          currentSegments = Array.isArray(transcriptRow.segmentsJson)
            ? transcriptRow.segmentsJson
            : [];

          const existingCorrections = await db
            .select()
            .from(corrections)
            .where(eq(corrections.transcriptId, activeTranscriptId))
            .orderBy(asc(corrections.orderIndex));

          nextCorrectionOrderIndex =
            existingCorrections.length > 0
              ? existingCorrections[existingCorrections.length - 1].orderIndex + 1
              : 0;
          existingSnippetKeys = new Set(
            existingCorrections.map(
              (c) => `${c.originalSnippet}:::${c.suggestedSnippet}`
            )
          );

          // Connect to Gemini Live Transcription model using v1beta (with v1alpha fallback)
          const connectWithVersion = async (version: 'v1beta' | 'v1alpha') => {
            const ai = getLiveGeminiClient(version);
            let sessionEstablished = false;
            const session = await ai.live.connect({
              model: 'gemini-3.5-transcribe-live',
              config: {
                responseModalities: [Modality.TEXT],
                inputAudioTranscription: {
                  languageCodes: [], // Auto-detect Malayalam, English, and mixed speech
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
              // Ignore close errors
            }
            liveSession = null;
            return;
          }

          isAuthenticated = true;
          clearTimeout(authTimer);
          sendJson({
            type: 'ready',
            projectId: activeProjectId,
            transcript: {
              ...transcriptRow,
              formattedText: currentFormattedText,
              scriptFormatType: currentScriptFormatType,
            },
            corrections: existingCorrections,
          });
        } catch (err: unknown) {
          console.error('WebSocket auth/connect failure:', err);
          const rawMessage =
            err instanceof Error
              ? err.message
              : 'Unable to start live dictation session.';
          const isConfigErr = rawMessage.includes('GEMINI_API_KEY');
          sendJson({
            type: 'error',
            code: isConfigErr ? 'AI_UNCONFIGURED' : 'UPSTREAM_CONNECT_FAILED',
            message: rawMessage,
          });
          clientWs.close(4002, 'Connection failed');
        } finally {
          isAuthenticating = false;
        }
        return;
      }

      // Handle authenticated stream messages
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
        lastFormattedWordCount = countWords(currentFinalText);
        const syncedWordCount = countWords(
          currentFinalText || currentFormattedText
        );
        const syncedLang = detectScriptLanguage(
          currentFinalText || currentFormattedText
        );
        persistChain = persistChain.then(async () => {
          if (!activeTranscriptId) return;
          await db
            .update(transcripts)
            .set({
              finalText: currentFinalText,
              formattedText: currentFormattedText,
              wordCount: syncedWordCount,
              detectedLanguage: syncedLang,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(transcripts.id, activeTranscriptId),
                eq(transcripts.userId, profileId)
              )
            )
            .catch(() => undefined);
        });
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
