export type ScriptFormatType =
  | 'narration'
  | 'dialogue'
  | 'video_script'
  | 'educational'
  | 'promotional';

export type FormattedBlockType =
  | 'heading'
  | 'scene_heading'
  | 'paragraph'
  | 'character_dialogue'
  | 'voice_over'
  | 'action';

export interface FormattedScriptBlock {
  type: FormattedBlockType;
  speaker?: string;
  location?: string;
  timeOfDay?: string;
  text: string;
}

const SENTENCE_END_REGEX = /[.?!\u0964]["'”’)]*$/;

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Cleanly appends a finalized live speech chunk into an evolving multi-paragraph script.
 * Automatically inserts paragraph breaks (\n\n) on natural pauses, turn completions,
 * or after balanced 3-sentence / ~55-word paragraphs without creating erratic micro-breaks.
 */
export function appendLiveParagraphChunk(
  existing: string,
  incoming: string,
  options: { pauseMs?: number; turnComplete?: boolean } = {}
): string {
  const cleanIncoming = incoming
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  if (!cleanIncoming) return existing;

  const trimmedExisting = existing.trimEnd();
  if (!trimmedExisting) return cleanIncoming;

  const paragraphs = trimmedExisting.split(/\n{2,}/);
  const currentParagraph = paragraphs[paragraphs.length - 1] || '';
  const currentParaWords = countWords(currentParagraph);
  const currentParaSentences = (
    currentParagraph.match(/[.?!\u0964]+(?=\s|$)/g) || []
  ).length;
  const endsWithSentence = SENTENCE_END_REGEX.test(currentParagraph);

  const pauseMs = options.pauseMs ?? 0;
  const shouldBreakParagraph =
    (pauseMs >= 2200 && currentParaWords >= 16 && endsWithSentence) ||
    (Boolean(options.turnComplete) &&
      currentParaWords >= 32 &&
      endsWithSentence) ||
    (endsWithSentence && (currentParaSentences >= 3 || currentParaWords >= 55));

  if (shouldBreakParagraph) {
    return `${trimmedExisting}\n\n${cleanIncoming}`;
  }

  const startsWithPunctuation = /^[,.;:!?\u0964)]/.test(cleanIncoming);
  if (startsWithPunctuation) {
    return `${trimmedExisting}${cleanIncoming}`;
  }

  return `${trimmedExisting} ${cleanIncoming}`;
}

/**
 * Normalizes line breaks, removes excessive blank lines, and keeps dialogue indentation tidy.
 */
export function normalizeFormattedScriptSpacing(text: string): string {
  return (text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      // Preserve intentional 4-space dialogue indentation while trimming trailing spaces
      const leading = line.match(/^\s{2,4}/)?.[0] || '';
      const content = line.trim();
      return content ? `${leading}${content}` : '';
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Deterministic fallback paragraph organizer when AI formatting is not run yet
 * or when input is short/raw prose. Never invents speakers, locations, or headings.
 */
export function organizeIntoCleanParagraphs(text: string): string {
  const clean = (text || '').trim();
  if (!clean) return '';

  // If text already has intentional paragraph breaks, normalize each paragraph cleanly
  const existingParas = clean
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const resultParas: string[] = [];
  for (const para of existingParas) {
    const sentences = para
      .split(/(?<=[.?!\u0964])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (sentences.length <= 3 && countWords(para) <= 65) {
      resultParas.push(para);
      continue;
    }

    let bucket: string[] = [];
    let bucketWords = 0;
    for (const sentence of sentences) {
      const words = countWords(sentence);
      if (
        bucket.length > 0 &&
        (bucket.length >= 3 || bucketWords + words > 60)
      ) {
        resultParas.push(bucket.join(' '));
        bucket = [sentence];
        bucketWords = words;
      } else {
        bucket.push(sentence);
        bucketWords += words;
      }
    }
    if (bucket.length > 0) {
      resultParas.push(bucket.join(' '));
    }
  }

  return resultParas.join('\n\n');
}

/**
 * Renders structured AI script blocks into clean, aligned, professional script text.
 * Never invents empty fields (Location/Time are omitted unless explicitly provided).
 */
export function formatBlocksToScriptText(
  blocks: FormattedScriptBlock[],
  formatType: ScriptFormatType
): string {
  const sections: string[] = [];

  for (const block of blocks) {
    const text = (block.text || '').trim();
    if (!text && block.type !== 'scene_heading') continue;

    switch (block.type) {
      case 'scene_heading': {
        const meta: string[] = [];
        if (block.location?.trim()) meta.push(block.location.trim());
        if (block.timeOfDay?.trim()) meta.push(block.timeOfDay.trim());
        const suffix = meta.length > 0 ? ` — ${meta.join(' · ')}` : '';
        sections.push(`${text.toUpperCase()}${suffix}`);
        break;
      }
      case 'heading': {
        sections.push(text);
        break;
      }
      case 'character_dialogue': {
        const speaker = (block.speaker || '').trim();
        if (speaker) {
          sections.push(`${speaker.toUpperCase()}:\n    ${text}`);
        } else {
          sections.push(`    ${text}`);
        }
        break;
      }
      case 'voice_over': {
        if (formatType === 'video_script' || formatType === 'promotional') {
          sections.push(`[VOICE-OVER]\n${text}`);
        } else {
          sections.push(text);
        }
        break;
      }
      case 'action': {
        sections.push(`[${text}]`);
        break;
      }
      case 'paragraph':
      default: {
        sections.push(text);
        break;
      }
    }
  }

  return normalizeFormattedScriptSpacing(sections.join('\n\n'));
}

/**
 * Splits a long script along paragraph and sentence boundaries so formatting models
 * can process arbitrary-length Malayalam, English, and mixed scripts without output truncation.
 */
export function splitTextIntoFormattingChunks(
  text: string,
  maxChars = 3200
): string[] {
  const clean = (text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paragraphs = clean
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      units.push(para);
      continue;
    }
    const sentences = para
      .split(/(?<=[.?!\u0964])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let current = '';
    for (const sentence of sentences) {
      if (sentence.length > maxChars) {
        if (current) {
          units.push(current);
          current = '';
        }
        // Hard-split extremely long run-on sentence on whitespace
        const words = sentence.split(/\s+/);
        let wordBuf = '';
        for (const w of words) {
          if (wordBuf && wordBuf.length + 1 + w.length > maxChars) {
            units.push(wordBuf);
            wordBuf = w;
          } else {
            wordBuf = wordBuf ? `${wordBuf} ${w}` : w;
          }
        }
        if (wordBuf) units.push(wordBuf);
      } else if (current && current.length + 1 + sentence.length > maxChars) {
        units.push(current);
        current = sentence;
      } else {
        current = current ? `${current} ${sentence}` : sentence;
      }
    }
    if (current) units.push(current);
  }

  const chunks: string[] = [];
  let bucket = '';
  for (const unit of units) {
    if (bucket && bucket.length + 2 + unit.length > maxChars) {
      chunks.push(bucket);
      bucket = unit;
    } else {
      bucket = bucket ? `${bucket}\n\n${unit}` : unit;
    }
  }
  if (bucket) chunks.push(bucket);
  return chunks;
}

/**
 * Safety guard ensuring a formatting pass did not strip first-person pronouns
 * (Malayalam "ഞാൻ/എനിക്ക്/എന്റെ/ഞങ്ങൾ/നമ്മൾ" or English "I/my/we") and rewrite into third-person.
 */
export function hasFirstPersonShiftViolation(
  sourceText: string,
  formattedText: string
): boolean {
  const srcMlFirst =
    /[\u0D1E][\u0D3E][\u0D7B]|ഞാൻ|ഞങ്ങൾ|എനിക്ക്|എന്റെ|നമ്മൾ|നമ്മുടെ/.test(
      sourceText
    );
  const outMlFirst =
    /[\u0D1E][\u0D3E][\u0D7B]|ഞാൻ|ഞങ്ങൾ|എനിക്ക്|എന്റെ|നമ്മൾ|നമ്മുടെ/.test(
      formattedText
    );
  if (srcMlFirst && !outMlFirst) {
    return true;
  }

  const srcEnFirst = /\b(I|I'm|I've|I'll|I'd|my|mine|myself|we|our|us)\b/i.test(
    sourceText
  );
  const outEnFirst = /\b(I|I'm|I've|I'll|I'd|my|mine|myself|we|our|us)\b/i.test(
    formattedText
  );
  if (srcEnFirst && !outEnFirst) {
    return true;
  }

  return false;
}
