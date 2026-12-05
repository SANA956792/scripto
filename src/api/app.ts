import express, { Express, NextFunction, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { db, isDatabaseConfigured } from '../db/index.ts';
import { appConfig } from '../db/schema.ts';
import {
  buildDocxExport,
  buildTxtExport,
  ExportScope,
} from '../services/exportService.ts';
import {
  formatProfessionalScript,
  GeminiApiError,
  GeminiQuotaError,
  generateProofreadCorrections,
  generateScenesFromScript,
  transcribeAudioFile,
  transcribeLiveAudioChunk,
  transliterateManglishToMalayalam,
} from '../services/geminiService.ts';
import {
  ensureVapidKeys,
  sendPushNotificationDirect,
} from '../services/pushNotificationService.ts';

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const STORAGE_ROOT = IS_VERCEL
  ? path.join('/tmp', 'scripto-storage')
  : path.resolve(process.cwd(), 'storage');
export const AUDIO_STORAGE_ROOT = path.join(STORAGE_ROOT, 'audio');
export const BRANDING_STORAGE_ROOT = path.join(STORAGE_ROOT, 'branding');
const BRANDING_META_FALLBACK_FILE = path.join(
  BRANDING_STORAGE_ROOT,
  'branding-meta.json'
);

const DEFAULT_LOGO_PUBLIC_PATH =
  '/assets/aistudio/Orange_Quill_App_Icon_6a2703c2.png';
const BRANDING_CONFIG_KEY = 'studio_branding_logo';

function resolveDefaultLogoDiskPath(): string {
  const candidates = [
    path.resolve(
      process.cwd(),
      'public',
      'assets',
      'aistudio',
      'Orange_Quill_App_Icon_6a2703c2.png'
    ),
    path.resolve(
      process.cwd(),
      'dist',
      'assets',
      'aistudio',
      'Orange_Quill_App_Icon_6a2703c2.png'
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mpeg3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/vnd.wave',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/ogg',
  'application/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
  'video/webm',
  'video/mp4',
]);

const EXT_TO_CANONICAL_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.mp4': 'audio/mp4',
};

const MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mpeg3': '.mp3',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/vnd.wave': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/opus': '.ogg',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'video/webm': '.webm',
  'video/mp4': '.mp4',
};

function resolveUploadedAudioMime(
  mimetype: string,
  originalname?: string
): string | null {
  const baseMime = (mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(originalname || '').toLowerCase();

  if (ALLOWED_AUDIO_MIME_TYPES.has(baseMime)) {
    if (baseMime === 'application/ogg' || baseMime === 'audio/opus') {
      return 'audio/ogg';
    }
    if (baseMime === 'audio/mp3' || baseMime === 'audio/mpeg3') {
      return 'audio/mpeg';
    }
    if (
      baseMime === 'audio/wave' ||
      baseMime === 'audio/x-wav' ||
      baseMime === 'audio/vnd.wave'
    ) {
      return 'audio/wav';
    }
    if (baseMime === 'audio/m4a' || baseMime === 'audio/x-m4a') {
      return 'audio/mp4';
    }
    if (baseMime === 'audio/x-flac') return 'audio/flac';
    return baseMime;
  }

  if (
    (!baseMime ||
      baseMime === 'application/octet-stream' ||
      baseMime === 'binary/octet-stream') &&
    EXT_TO_CANONICAL_MIME[ext]
  ) {
    return EXT_TO_CANONICAL_MIME[ext];
  }

  return null;
}

const MAX_AUDIO_SIZE_BYTES = 100 * 1024 * 1024;

const rateBuckets = new Map<string, number[]>();
function createRateLimiter(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.path.split('/')[2] || 'api'}`;
    const now = Date.now();
    const history = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
    if (history.length >= maxRequests) {
      const retryAfterSeconds = Math.ceil(windowMs / 1000);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'Rate limit exceeded. Please wait a moment before trying again.',
        code: 'RESOURCE_EXHAUSTED',
        retryAfterSeconds,
      });
      return;
    }
    history.push(now);
    rateBuckets.set(key, history);
    next();
  };
}

const aiRateLimiter = createRateLimiter(25, 60 * 1000);
const liveChunkRateLimiter = createRateLimiter(120, 60 * 1000);
const uploadRateLimiter = createRateLimiter(30, 60 * 1000);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_AUDIO_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    const resolvedMime = resolveUploadedAudioMime(file.mimetype, file.originalname);
    if (!resolvedMime) {
      cb(
        new Error(
          `Unsupported audio format (${file.mimetype || file.originalname}). Supported: MP3, WAV, M4A, AAC, OGG, FLAC, WEBM.`
        )
      );
      return;
    }
    cb(null, true);
  },
});

function sanitizeFilename(name: string): string {
  const safe = name
    .replace(/[^\w\s\u0D00-\u0D7F-]/g, '')
    .trim()
    .replace(/\s+/g, '_');
  return safe.slice(0, 64) || 'scripto_export';
}

const MAX_LOGO_SIZE_BYTES = 10 * 1024 * 1024;

const ALLOWED_LOGO_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/svg+xml',
  'image/webp',
]);

const LOGO_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

const LOGO_MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
};

function resolveUploadedLogoMime(
  mimetype: string,
  originalname?: string
): string | null {
  const baseMime = (mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(originalname || '').toLowerCase();

  if (ALLOWED_LOGO_MIMES.has(baseMime)) {
    return baseMime === 'image/jpg' ? 'image/jpeg' : baseMime;
  }

  if (
    (!baseMime ||
      baseMime === 'application/octet-stream' ||
      baseMime === 'binary/octet-stream') &&
    LOGO_EXT_TO_MIME[ext]
  ) {
    return LOGO_EXT_TO_MIME[ext];
  }

  return null;
}

function validateAndInspectLogoBuffer(
  buffer: Buffer,
  mimeType: string
): { valid: boolean; width: number | null; height: number | null } {
  if (!buffer || buffer.length === 0) {
    return { valid: false, width: null, height: null };
  }

  if (mimeType === 'image/png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 24 || !buffer.subarray(0, 8).equals(pngSig)) {
      return { valid: false, width: null, height: null };
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return {
      valid: width > 0 && height > 0,
      width: width > 0 ? width : null,
      height: height > 0 ? height : null,
    };
  }

  if (mimeType === 'image/jpeg') {
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
      return { valid: false, width: null, height: null };
    }
    let width: number | null = null;
    let height: number | null = null;
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        height = buffer.readUInt16BE(offset + 5);
        width = buffer.readUInt16BE(offset + 7);
        break;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
      } else {
        const segLen = buffer.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
    return { valid: true, width, height };
  }

  if (mimeType === 'image/webp') {
    if (
      buffer.length < 16 ||
      buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return { valid: false, width: null, height: null };
    }
    return { valid: true, width: null, height: null };
  }

  if (mimeType === 'image/svg+xml') {
    const fullSvg = buffer.toString('utf8');
    const hasSvgTag = /<svg[\s>]/i.test(fullSvg.slice(0, 4096));
    const hasUnsafeScript =
      /<script[\s>]/i.test(fullSvg) ||
      /\son[a-z]+\s*=/i.test(fullSvg) ||
      /javascript\s*:/i.test(fullSvg);
    return { valid: hasSvgTag && !hasUnsafeScript, width: null, height: null };
  }

  return { valid: false, width: null, height: null };
}

function resolveSafeBrandingPath(storageKey: string): string {
  const cleaned = storageKey.replace(/^[/\\]+/, '');
  const resolved = path.resolve(BRANDING_STORAGE_ROOT, cleaned);
  if (!resolved.startsWith(BRANDING_STORAGE_ROOT + path.sep)) {
    throw new Error('Invalid branding storage path.');
  }
  return resolved;
}

async function deleteBrandingFileSafely(storageKey: string): Promise<void> {
  if (!storageKey) return;
  try {
    const filePath = resolveSafeBrandingPath(storageKey);
    await fsp.unlink(filePath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.error('Failed to delete branding file:', err);
    }
  }
}

interface StoredBrandingRecord {
  storageKey: string;
  mimeType: string;
  originalFilename: string;
  width: number | null;
  height: number | null;
  updatedAt: string;
}

async function readBrandingMetadata(): Promise<StoredBrandingRecord | null> {
  if (isDatabaseConfigured()) {
    try {
      const [row] = await db
        .select()
        .from(appConfig)
        .where(eq(appConfig.key, BRANDING_CONFIG_KEY))
        .limit(1);
      if (row?.value) {
        return JSON.parse(row.value) as StoredBrandingRecord;
      }
    } catch (err) {
      console.warn('Database branding read fallback to disk:', err);
    }
  }

  try {
    if (fs.existsSync(BRANDING_META_FALLBACK_FILE)) {
      const raw = await fsp.readFile(BRANDING_META_FALLBACK_FILE, 'utf8');
      return JSON.parse(raw) as StoredBrandingRecord;
    }
  } catch {
    // Ignore fallback file parse errors
  }

  return null;
}

async function saveBrandingMetadata(payload: StoredBrandingRecord): Promise<void> {
  await fsp.mkdir(BRANDING_STORAGE_ROOT, { recursive: true });
  await fsp.writeFile(
    BRANDING_META_FALLBACK_FILE,
    JSON.stringify(payload),
    'utf8'
  );

  if (isDatabaseConfigured()) {
    try {
      await db
        .insert(appConfig)
        .values({
          key: BRANDING_CONFIG_KEY,
          value: JSON.stringify(payload),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: appConfig.key,
          set: {
            value: JSON.stringify(payload),
            updatedAt: new Date(),
          },
        });
    } catch (err) {
      console.warn('Database branding write skipped (using disk fallback):', err);
    }
  }
}

async function clearBrandingMetadata(): Promise<void> {
  try {
    await fsp.unlink(BRANDING_META_FALLBACK_FILE);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('Failed to remove fallback branding metadata:', err);
    }
  }

  if (isDatabaseConfigured()) {
    try {
      await db.delete(appConfig).where(eq(appConfig.key, BRANDING_CONFIG_KEY));
    } catch (err) {
      console.warn('Database branding delete skipped:', err);
    }
  }
}

async function getStoredBranding(): Promise<{
  record: StoredBrandingRecord | null;
  logoUrl: string;
  isCustom: boolean;
  mimeType: string;
  originalFilename: string;
  width: number | null;
  height: number | null;
  updatedAt: string;
}> {
  try {
    const parsed = await readBrandingMetadata();
    if (parsed?.storageKey) {
      const diskPath = resolveSafeBrandingPath(parsed.storageKey);
      if (fs.existsSync(diskPath)) {
        const version = encodeURIComponent(parsed.updatedAt || 'custom');
        return {
          record: parsed,
          logoUrl: `/api/branding/logo?v=${version}`,
          isCustom: true,
          mimeType: parsed.mimeType || 'image/png',
          originalFilename: parsed.originalFilename || 'studio-logo',
          width: typeof parsed.width === 'number' ? parsed.width : null,
          height: typeof parsed.height === 'number' ? parsed.height : null,
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    console.error('Failed to read studio branding config:', err);
  }

  return {
    record: null,
    logoUrl: DEFAULT_LOGO_PUBLIC_PATH,
    isCustom: false,
    mimeType: 'image/png',
    originalFilename: 'Orange Quill App Icon.png',
    width: 1254,
    height: 1254,
    updatedAt: 'default',
  };
}

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_LOGO_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    const resolvedMime = resolveUploadedLogoMime(file.mimetype, file.originalname);
    if (!resolvedMime) {
      cb(
        new Error(
          `Unsupported logo format (${file.mimetype || file.originalname}). Supported: PNG, JPG, SVG, WEBP.`
        )
      );
      return;
    }
    cb(null, true);
  },
});

export function jsonErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  console.error('Express error handler caught:', err);
  const errAny = err as { status?: number; statusCode?: number; message?: string };
  const status =
    typeof errAny?.status === 'number'
      ? errAny.status
      : typeof errAny?.statusCode === 'number'
        ? errAny.statusCode
        : 500;
  const message =
    err instanceof Error ? err.message : 'An unexpected server error occurred.';
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
}

export function createApiApp(): Express {
  const app = express();
  app.set('trust proxy', 1);

  // Origin-validated CORS & preflight handling
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      let allowed = false;
      try {
        const parsedOrigin = new URL(origin);
        const hostHeader = (
          (req.headers['x-forwarded-host'] as string) ||
          req.headers.host ||
          ''
        )
          .split(',')[0]
          .trim();
        const appUrlOrigin = process.env.APP_URL
          ? new URL(process.env.APP_URL).origin
          : null;

        if (
          (appUrlOrigin && origin === appUrlOrigin) ||
          (hostHeader && parsedOrigin.host === hostHeader) ||
          parsedOrigin.hostname === 'localhost' ||
          parsedOrigin.hostname === '127.0.0.1' ||
          parsedOrigin.hostname.endsWith('.run.app') ||
          parsedOrigin.hostname.endsWith('.vercel.app')
        ) {
          allowed = true;
        }
      } catch {
        allowed = false;
      }

      if (allowed) {
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader(
          'Access-Control-Allow-Methods',
          'GET, POST, PATCH, PUT, DELETE, OPTIONS'
        );
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, x-client-info'
        );
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  // Public health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'Scripto' });
  });

  // Live dictation transport & runtime capability discovery (never exposes secrets)
  app.get('/api/live-dictation/config', (_req: Request, res: Response) => {
    const configuredWsUrl = (process.env.LIVE_DICTATION_WS_URL || '').trim();
    const wsSupported = !IS_VERCEL || Boolean(configuredWsUrl);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      runtime: IS_VERCEL ? 'vercel' : 'node',
      wsSupported,
      wsUrl: configuredWsUrl || null,
      httpChunkEndpoint: '/api/ai/live-chunk',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  // Studio Branding endpoints (Header, Dashboard, Favicon, PWA Manifest)
  app.get('/api/branding', async (_req: Request, res: Response) => {
    try {
      const branding = await getStoredBranding();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        logoUrl: branding.logoUrl,
        isCustom: branding.isCustom,
        mimeType: branding.mimeType,
        originalFilename: branding.originalFilename,
        width: branding.width,
        height: branding.height,
        updatedAt: branding.updatedAt,
      });
    } catch (error) {
      console.error('Error loading studio branding:', error);
      res.status(500).json({ error: 'Unable to load studio branding.' });
    }
  });

  app.get('/api/branding/logo', async (_req: Request, res: Response) => {
    try {
      const branding = await getStoredBranding();
      const targetPath = branding.record
        ? resolveSafeBrandingPath(branding.record.storageKey)
        : resolveDefaultLogoDiskPath();

      if (!fs.existsSync(targetPath)) {
        res.status(404).json({ error: 'Logo asset not found.' });
        return;
      }

      const stat = await fsp.stat(targetPath);
      const headers: Record<string, string | number> = {
        'Content-Type': branding.mimeType,
        'Content-Length': stat.size,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache, must-revalidate',
      };
      if (branding.mimeType === 'image/svg+xml') {
        headers['Content-Security-Policy'] = 'sandbox';
      }
      res.writeHead(200, headers);
      fs.createReadStream(targetPath).pipe(res);
    } catch (error) {
      console.error('Error streaming studio logo:', error);
      res.status(500).json({ error: 'Unable to serve studio logo.' });
    }
  });

  app.get(
    ['/manifest.webmanifest', '/api/branding/manifest.webmanifest'],
    async (_req: Request, res: Response) => {
      try {
        const branding = await getStoredBranding();
        const isSvg = branding.mimeType === 'image/svg+xml';
        const iconSizes = isSvg
          ? 'any'
          : branding.width &&
              branding.height &&
              branding.width >= 512 &&
              branding.height >= 512
            ? `192x192 512x512 ${branding.width}x${branding.height}`
            : branding.width && branding.height
              ? `${branding.width}x${branding.height} 192x192 512x512`
              : '192x192 512x512';

        const manifest = {
          id: '/',
          name: 'Scripto',
          short_name: 'Scripto',
          description:
            'AI-powered Malayalam and English voice-to-script studio with lossless proofreading, scene separation, and multi-format export.',
          theme_color: '#4f46e5',
          background_color: '#f8fafc',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: branding.logoUrl,
              sizes: iconSizes,
              type: branding.mimeType,
              purpose: 'any',
            },
          ],
        };

        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.json(manifest);
      } catch (error) {
        console.error('Error generating dynamic manifest:', error);
        res.status(500).json({ error: 'Unable to generate app manifest.' });
      }
    }
  );

  app.post(
    '/api/branding/logo',
    uploadRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      logoUpload.single('logo')(req, res, (err: unknown) => {
        if (err) {
          const message =
            err instanceof Error ? err.message : 'Invalid logo file upload.';
          res.status(400).json({ error: message });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      try {
        const file = req.file;
        if (!file || !file.buffer || file.buffer.length === 0) {
          res.status(400).json({ error: 'Please select a valid logo image file.' });
          return;
        }

        const mimeType = resolveUploadedLogoMime(file.mimetype, file.originalname);
        if (!mimeType) {
          res.status(400).json({
            error: 'Unsupported image format. Please upload PNG, JPG, SVG, or WEBP.',
          });
          return;
        }

        const inspected = validateAndInspectLogoBuffer(file.buffer, mimeType);
        if (!inspected.valid) {
          res.status(400).json({
            error: 'The uploaded file is not a valid PNG, JPG, SVG, or WEBP image.',
          });
          return;
        }

        const ext = LOGO_MIME_TO_EXT[mimeType] || '.png';
        const storageKey = `logo_${crypto.randomUUID()}${ext}`;
        const destPath = resolveSafeBrandingPath(storageKey);

        const previousBranding = await getStoredBranding();
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, file.buffer);

        const nowIso = new Date().toISOString();
        const safeOriginalName = path
          .basename(file.originalname || `studio-logo${ext}`)
          .replace(/[^\w.\-\u0D00-\u0D7F ]/g, '_')
          .slice(0, 120);

        const payload: StoredBrandingRecord = {
          storageKey,
          mimeType,
          originalFilename: safeOriginalName || `studio-logo${ext}`,
          width: inspected.width,
          height: inspected.height,
          updatedAt: nowIso,
        };

        await saveBrandingMetadata(payload);

        if (previousBranding.record?.storageKey) {
          await deleteBrandingFileSafely(previousBranding.record.storageKey);
        }

        const version = encodeURIComponent(nowIso);
        res.status(201).json({
          logoUrl: `/api/branding/logo?v=${version}`,
          isCustom: true,
          mimeType: payload.mimeType,
          originalFilename: payload.originalFilename,
          width: payload.width,
          height: payload.height,
          updatedAt: payload.updatedAt,
        });
      } catch (error) {
        console.error('Error uploading studio logo:', error);
        res.status(500).json({ error: 'Unable to save studio logo.' });
      }
    }
  );

  app.delete('/api/branding/logo', async (_req: Request, res: Response) => {
    try {
      const previousBranding = await getStoredBranding();
      await clearBrandingMetadata();

      if (previousBranding.record?.storageKey) {
        await deleteBrandingFileSafely(previousBranding.record.storageKey);
      }

      res.json({
        logoUrl: DEFAULT_LOGO_PUBLIC_PATH,
        isCustom: false,
        mimeType: 'image/png',
        originalFilename: 'Orange Quill App Icon.png',
        width: 1254,
        height: 1254,
        updatedAt: 'default',
      });
    } catch (error) {
      console.error('Error resetting studio logo:', error);
      res.status(500).json({ error: 'Unable to restore default logo.' });
    }
  });

  // --- STATELESS AI PROCESSING ENDPOINTS (NO PERSONAL USER STORAGE ON SERVER) ---

  app.post(
    '/api/ai/live-chunk',
    liveChunkRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      upload.single('audio')(req, res, (err: unknown) => {
        if (err) {
          const message =
            err instanceof Error ? err.message : 'Invalid live audio chunk.';
          res.status(400).json({ error: message });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      try {
        const file = req.file;
        if (!file || !file.buffer || file.size === 0) {
          res.status(400).json({ error: 'No audio chunk was provided.' });
          return;
        }

        const baseMime =
          resolveUploadedAudioMime(file.mimetype, file.originalname) ||
          'audio/wav';
        const languageMode =
          typeof req.body?.languageMode === 'string' &&
          ['auto', 'ml', 'en', 'mixed'].includes(req.body.languageMode)
            ? req.body.languageMode
            : 'auto';
        const previousContext =
          typeof req.body?.previousContext === 'string'
            ? req.body.previousContext.slice(-200)
            : '';

        const result = await transcribeLiveAudioChunk({
          audioBuffer: file.buffer,
          mimeType: baseMime,
          languageMode,
          previousContext,
        });

        res.json(result);
      } catch (error: unknown) {
        if (error instanceof GeminiQuotaError) {
          if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
            res.setHeader('Retry-After', String(error.retryAfterSeconds));
          }
          res.status(429).json({
            error: error.message,
            code: error.code || 'RESOURCE_EXHAUSTED',
            retryAfterSeconds: error.retryAfterSeconds ?? null,
          });
          return;
        }
        const statusCode =
          error instanceof GeminiApiError ? error.statusCode : 500;
        const message =
          error instanceof Error
            ? error.message
            : 'Live audio chunk transcription failed.';
        console.error('Live chunk transcription error:', error);
        res.status(statusCode).json({
          error: message,
          code: error instanceof GeminiApiError ? error.code : undefined,
        });
      }
    }
  );

  app.post(
    '/api/ai/transcribe',
    aiRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      upload.single('audio')(req, res, (err: unknown) => {
        if (err) {
          const message =
            err instanceof Error ? err.message : 'Invalid audio upload.';
          res.status(400).json({ error: message });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      let tempFilePath: string | null = null;
      try {
        const file = req.file;
        if (!file || !file.buffer || file.size === 0) {
          res.status(400).json({ error: 'No audio file was provided.' });
          return;
        }

        const baseMime =
          resolveUploadedAudioMime(file.mimetype, file.originalname) ||
          'audio/webm';
        const ext =
          MIME_TO_EXT[baseMime] ||
          (EXT_TO_CANONICAL_MIME[
            path.extname(file.originalname || '').toLowerCase()
          ]
            ? path.extname(file.originalname || '').toLowerCase()
            : '.webm');

        const languageHint =
          typeof req.body?.languageHint === 'string' &&
          ['auto', 'ml', 'en', 'mixed'].includes(req.body.languageHint)
            ? req.body.languageHint
            : 'auto';

        tempFilePath = path.join(
          os.tmpdir(),
          `scripto-transcribe-${crypto.randomUUID()}${ext}`
        );
        await fsp.writeFile(tempFilePath, file.buffer);

        const result = await transcribeAudioFile({
          filePath: tempFilePath,
          mimeType: baseMime,
          fileSizeBytes: file.size,
          languageHint,
        });

        res.json(result);
      } catch (error: unknown) {
        if (error instanceof GeminiQuotaError) {
          if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
            res.setHeader('Retry-After', String(error.retryAfterSeconds));
          }
          res.status(429).json({
            error: error.message,
            code: error.code || 'RESOURCE_EXHAUSTED',
            retryAfterSeconds: error.retryAfterSeconds ?? null,
          });
          return;
        }
        const statusCode =
          error instanceof GeminiApiError ? error.statusCode : 500;
        const message =
          error instanceof Error
            ? error.message
            : 'Transcription failed due to an AI provider error.';
        console.error('Stateless transcription error:', error);
        res.status(statusCode).json({
          error: message,
          code: error instanceof GeminiApiError ? error.code : undefined,
        });
      } finally {
        if (tempFilePath) {
          await fsp.unlink(tempFilePath).catch(() => undefined);
        }
      }
    }
  );

  app.post('/api/ai/proofread', aiRateLimiter, async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      const languageHint =
        typeof req.body?.languageHint === 'string' ? req.body.languageHint : 'auto';
      const mode = req.body?.mode === 'live' ? 'live' : 'full';

      if (!text.trim()) {
        res.status(400).json({ error: 'Script text is required for proofreading.' });
        return;
      }

      const suggestions = await generateProofreadCorrections(text, languageHint, {
        mode,
      });
      res.json({ corrections: suggestions });
    } catch (error: unknown) {
      if (error instanceof GeminiQuotaError) {
        if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        res.status(429).json({
          error: error.message,
          code: error.code || 'RESOURCE_EXHAUSTED',
          retryAfterSeconds: error.retryAfterSeconds ?? null,
        });
        return;
      }
      const statusCode = error instanceof GeminiApiError ? error.statusCode : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to proofread script.';
      console.error('Stateless proofread error:', error);
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/ai/format', aiRateLimiter, async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const languageMode =
        typeof req.body?.languageMode === 'string' ? req.body.languageMode : 'auto';
      const platformFormat =
        typeof req.body?.platformFormat === 'string'
          ? req.body.platformFormat
          : 'youtube_video';
      const mode = req.body?.mode === 'live' ? 'live' : 'full';

      if (!text) {
        res
          .status(400)
          .json({ error: 'Please provide script text before formatting.' });
        return;
      }

      const result = await formatProfessionalScript({
        text,
        languageMode,
        platformFormat,
        mode,
      });
      res.json(result);
    } catch (error: unknown) {
      if (error instanceof GeminiQuotaError) {
        if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        res.status(429).json({
          error: error.message,
          code: error.code || 'RESOURCE_EXHAUSTED',
          retryAfterSeconds: error.retryAfterSeconds ?? null,
        });
        return;
      }
      const statusCode = error instanceof GeminiApiError ? error.statusCode : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to format script.';
      console.error('Stateless format error:', error);
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/ai/scenes', aiRateLimiter, async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const platformFormat =
        typeof req.body?.platformFormat === 'string'
          ? req.body.platformFormat
          : 'youtube_video';

      if (!text) {
        res
          .status(400)
          .json({ error: 'Script text is required before generating scenes.' });
        return;
      }

      const generated = await generateScenesFromScript(text, platformFormat);
      res.json({ scenes: generated });
    } catch (error: unknown) {
      if (error instanceof GeminiQuotaError) {
        if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        res.status(429).json({
          error: error.message,
          code: error.code || 'RESOURCE_EXHAUSTED',
          retryAfterSeconds: error.retryAfterSeconds ?? null,
        });
        return;
      }
      const statusCode = error instanceof GeminiApiError ? error.statusCode : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to generate scenes.';
      console.error('Stateless scenes error:', error);
      res.status(statusCode).json({ error: message });
    }
  });

  app.post(
    '/api/ai/transliterate',
    liveChunkRateLimiter,
    async (req: Request, res: Response) => {
      try {
        const text = typeof req.body?.text === 'string' ? req.body.text : '';
        const languageMode =
          typeof req.body?.languageMode === 'string'
            ? req.body.languageMode
            : 'auto';
        const force = Boolean(req.body?.force);

        if (!text.trim()) {
          res.json({ convertedText: text, changed: false });
          return;
        }

        const result = await transliterateManglishToMalayalam({
          text,
          languageMode,
          force,
        });
        res.json(result);
      } catch (error: unknown) {
        if (error instanceof GeminiQuotaError) {
          if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
            res.setHeader('Retry-After', String(error.retryAfterSeconds));
          }
          res.status(429).json({
            error: error.message,
            code: error.code || 'RESOURCE_EXHAUSTED',
            retryAfterSeconds: error.retryAfterSeconds ?? null,
          });
          return;
        }
        const statusCode = error instanceof GeminiApiError ? error.statusCode : 500;
        const message =
          error instanceof Error
            ? error.message
            : 'Unable to convert Manglish to Malayalam.';
        console.error('Stateless transliterate error:', error);
        res.status(statusCode).json({ error: message });
      }
    }
  );

  // --- STATELESS DOCUMENT EXPORT ENDPOINT ---

  app.post('/api/export/document', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const format = body.format;
      const scope = body.scope as ExportScope;

      if (!['docx', 'txt', 'pdf'].includes(format)) {
        res.status(400).json({ error: 'Unsupported export format.' });
        return;
      }
      if (
        !['original', 'corrected', 'formatted', 'scene_wise', 'complete'].includes(
          scope
        )
      ) {
        res.status(400).json({ error: 'Invalid export scope.' });
        return;
      }

      const projectTitle =
        typeof body.projectTitle === 'string' && body.projectTitle.trim()
          ? body.projectTitle.trim().slice(0, 120)
          : 'Scripto Script';
      const baseName = sanitizeFilename(projectTitle);
      const filename = `${baseName}_${scope}.${format}`;

      const payload = {
        projectTitle,
        platformFormat:
          typeof body.platformFormat === 'string'
            ? body.platformFormat
            : 'youtube_video',
        detectedLanguage:
          typeof body.detectedLanguage === 'string'
            ? body.detectedLanguage
            : 'auto',
        originalText: typeof body.originalText === 'string' ? body.originalText : '',
        finalText: typeof body.finalText === 'string' ? body.finalText : '',
        formattedText:
          typeof body.formattedText === 'string' ? body.formattedText : '',
        scriptFormatType:
          typeof body.scriptFormatType === 'string'
            ? body.scriptFormatType
            : 'narration',
        scenes: Array.isArray(body.scenes) ? body.scenes : [],
        scope,
      };

      res.setHeader('X-Export-Filename', encodeURIComponent(filename));

      if (format === 'txt') {
        const txtContent = buildTxtExport(payload);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        res.send(txtContent);
        return;
      }

      if (format === 'docx') {
        const buffer = await buildDocxExport(payload);
        res.setHeader(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        res.send(buffer);
        return;
      }

      res.json({ filename, payload });
    } catch (error) {
      console.error('Stateless export error:', error);
      res.status(500).json({ error: 'Unable to export script.' });
    }
  });

  // --- STATELESS WEB PUSH HELPERS ---

  app.get('/api/push/vapid-public-key', async (_req: Request, res: Response) => {
    try {
      const { publicKey } = await ensureVapidKeys();
      res.json({ publicKey });
    } catch (error) {
      console.error('Error fetching VAPID public key:', error);
      res.status(500).json({ error: 'Unable to initialize push notifications.' });
    }
  });

  app.post('/api/push/test', async (req: Request, res: Response) => {
    try {
      const sub = req.body?.subscription;
      if (
        !sub ||
        typeof sub.endpoint !== 'string' ||
        !sub.keys ||
        typeof sub.keys.p256dh !== 'string' ||
        typeof sub.keys.auth !== 'string'
      ) {
        res.status(400).json({
          error:
            'No active browser push subscription found. Click Enable Notifications first.',
        });
        return;
      }

      let parsedEndpoint: URL;
      try {
        parsedEndpoint = new URL(sub.endpoint);
      } catch {
        res.status(400).json({ error: 'Invalid push endpoint URL.' });
        return;
      }
      if (parsedEndpoint.protocol !== 'https:') {
        res.status(400).json({ error: 'Push endpoint must use HTTPS.' });
        return;
      }

      await sendPushNotificationDirect(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        },
        {
          title: 'Scripto',
          body: 'Push notifications are active on this device.',
          url: '/?section=scripts&tab=work',
          tag: `test-${Date.now()}`,
        }
      );

      res.json({ sentCount: 1 });
    } catch (error) {
      console.error('Error sending test push:', error);
      res.status(500).json({ error: 'Unable to send test notification.' });
    }
  });

  // Never allow unmatched /api/* endpoints to fall through to SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  return app;
}
