/**
 * Lossless 16-bit PCM WAV encoding utilities for preserving original spoken voice audio.
 */

export function float32ToInt16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const sample = Math.max(-1, Math.min(1, input[i] ?? 0));
    output[i] =
      sample < 0
        ? Math.max(-32768, Math.round(sample * 0x8000))
        : Math.min(32767, Math.round(sample * 0x7fff));
  }
  return output;
}

export function countInt16Samples(chunks: Int16Array[]): number {
  let totalSamples = 0;
  for (const chunk of chunks) {
    totalSamples += chunk.length;
  }
  return totalSamples;
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function encodeInt16ChunksToWavBuffer(
  chunks: Int16Array[],
  sampleRate: number,
  numChannels = 1
): Uint8Array {
  const safeSampleRate =
    Number.isFinite(sampleRate) && sampleRate >= 8000
      ? Math.round(sampleRate)
      : 16000;
  const channels = numChannels === 2 ? 2 : 1;
  const totalSamples = countInt16Samples(chunks);

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');

  // fmt sub-chunk (PCM = 1, 16-bit)
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, safeSampleRate, true);
  view.setUint32(28, safeSampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);

  // data sub-chunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      view.setInt16(offset, chunk[i], true);
      offset += 2;
    }
  }

  return new Uint8Array(buffer);
}

export function encodeInt16ChunksToWavBlob(
  chunks: Int16Array[],
  sampleRate: number,
  numChannels = 1
): Blob {
  const wavBytes = encodeInt16ChunksToWavBuffer(
    chunks,
    sampleRate,
    numChannels
  );
  return new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
}

const MIME_TO_EXTENSION: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/webm': '.webm',
  'video/webm': '.webm',
  'video/mp4': '.mp4',
};

const EXTENSION_TO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.mp4': 'audio/mp4',
};

export function resolveAudioMimeType(
  mimeType?: string,
  filename?: string
): string {
  const baseMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (
    baseMime.startsWith('audio/') ||
    baseMime === 'video/webm' ||
    baseMime === 'video/mp4'
  ) {
    return baseMime;
  }
  const extMatch = filename?.trim().match(/(\.[a-z0-9]{2,5})$/i);
  if (extMatch) {
    const mapped = EXTENSION_TO_MIME[extMatch[1].toLowerCase()];
    if (mapped) return mapped;
  }
  return 'audio/wav';
}

export function buildAudioDownloadFilename(
  title: string | undefined,
  mimeType?: string,
  originalFilename?: string
): string {
  const cleanedBase = (title || 'voicescript_voice')
    .replace(/\.[^.]+$/, '')
    .replace(/[^\w\s\u0D00-\u0D7F-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 64);

  const baseName = cleanedBase || 'voicescript_voice';

  const origExtMatch = originalFilename?.trim().match(/(\.[a-z0-9]{2,5})$/i);
  if (origExtMatch) {
    return `${baseName}${origExtMatch[1].toLowerCase()}`;
  }

  const baseMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXTENSION[baseMime] || '.wav';
  return `${baseName}${ext}`;
}
