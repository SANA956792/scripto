import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import { and, asc, desc, eq } from 'drizzle-orm';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { db } from './src/db/index.ts';
import {
  appConfig,
  corrections,
  exportsTable,
  profiles,
  projects,
  pushSubscriptions,
  recordings,
  scenes,
  transcripts,
  workTasks,
} from './src/db/schema.ts';
import { AuthRequest, requireAuth } from './src/middleware/auth.ts';
import { getPublicSupabaseConfig } from './src/lib/supabase-admin.ts';
import {
  formatProfessionalScript,
  GeminiApiError,
  GeminiQuotaError,
  generateProofreadCorrections,
  generateScenesFromScript,
  transcribeAudioFile,
} from './src/services/geminiService.ts';
import {
  buildDocxExport,
  buildTxtExport,
  ExportScope,
} from './src/services/exportService.ts';
import { attachLiveDictationWebSocket } from './src/services/liveDictationWs.ts';
import {
  deactivatePushSubscription,
  ensureVapidKeys,
  getTodayKolkataDateStr,
  isValidDateStr,
  isValidTimeStr,
  kolkataDateTimeToUtc,
  sendPushPayloadToUser,
  startNotificationScheduler,
  upsertPushSubscription,
  VALID_REMINDER_OFFSETS,
} from './src/services/pushNotificationService.ts';
import {
  cancelScriptDeadlineReminders,
  listScriptReminders,
  scheduleScriptDeadlineReminder,
} from './src/services/scriptReminderService.ts';
import {
  cancelWorkTaskReminders,
  listWorkReminders,
  syncWorkTaskReminders,
} from './src/services/workReminderService.ts';
import { applyAcceptedCorrections } from './src/utils/correctionApplier.ts';
import {
  normalizeFormattedScriptSpacing,
  organizeIntoCleanParagraphs,
  ScriptFormatType,
} from './src/utils/scriptFormatter.ts';

const PORT = Number(process.env.PORT) || 3000;
const AUDIO_STORAGE_ROOT = path.resolve(process.cwd(), 'storage', 'audio');
const BRANDING_STORAGE_ROOT = path.resolve(process.cwd(), 'storage', 'branding');
const DEFAULT_LOGO_PUBLIC_PATH = '/assets/aistudio/Orange_Quill_App_Icon_6a2703c2.png';
const DEFAULT_LOGO_DISK_PATH = path.resolve(
  process.cwd(),
  'public',
  'assets',
  'aistudio',
  'Orange_Quill_App_Icon_6a2703c2.png'
);
const BRANDING_CONFIG_KEY = 'studio_branding_logo';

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

function resolveUploadedAudioMime(mimetype: string, originalname?: string): string | null {
  const baseMime = (mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(originalname || '').toLowerCase();

  if (ALLOWED_AUDIO_MIME_TYPES.has(baseMime)) {
    if (baseMime === 'application/ogg' || baseMime === 'audio/opus') return 'audio/ogg';
    if (baseMime === 'audio/mp3' || baseMime === 'audio/mpeg3') return 'audio/mpeg';
    if (baseMime === 'audio/wave' || baseMime === 'audio/x-wav' || baseMime === 'audio/vnd.wave') {
      return 'audio/wav';
    }
    if (baseMime === 'audio/m4a' || baseMime === 'audio/x-m4a') return 'audio/mp4';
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

const MAX_AUDIO_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB (supports lossless WAV & long audio)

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

function sanitizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(trimmed) ? trimmed : null;
}

function resolveSafeAudioPath(storageKey: string): string {
  const cleaned = storageKey.replace(/^[/\\]+/, '');
  const resolved = path.resolve(AUDIO_STORAGE_ROOT, cleaned);
  if (!resolved.startsWith(AUDIO_STORAGE_ROOT + path.sep)) {
    throw new Error('Invalid storage path.');
  }
  return resolved;
}

async function deleteAudioFileSafely(storageKey: string): Promise<void> {
  if (!storageKey) return;
  try {
    const filePath = resolveSafeAudioPath(storageKey);
    await fsp.unlink(filePath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.error('Failed to delete audio file:', err);
    }
  }
}

// Simple sliding-window rate limiter for AI and mutation endpoints
const rateBuckets = new Map<string, number[]>();
function createRateLimiter(maxRequests: number, windowMs: number) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const key = `${req.profile?.id || req.ip}:${req.path.split('/')[2] || 'api'}`;
    const now = Date.now();
    const history = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
    if (history.length >= maxRequests) {
      res.setHeader('Retry-After', Math.ceil(windowMs / 1000));
      res.status(429).json({
        error: 'Rate limit exceeded. Please wait a moment before trying again.',
      });
      return;
    }
    history.push(now);
    rateBuckets.set(key, history);
    next();
  };
}

const aiRateLimiter = createRateLimiter(20, 60 * 1000);
const uploadRateLimiter = createRateLimiter(30, 60 * 1000);
const activeTranscriptionJobs = new Map<string, Promise<unknown>>();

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

const MAX_LOGO_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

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

function resolveUploadedLogoMime(mimetype: string, originalname?: string): string | null {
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
    const [row] = await db
      .select()
      .from(appConfig)
      .where(eq(appConfig.key, BRANDING_CONFIG_KEY))
      .limit(1);

    if (row?.value) {
      const parsed = JSON.parse(row.value) as StoredBrandingRecord;
      if (parsed?.storageKey) {
        const diskPath = resolveSafeBrandingPath(parsed.storageKey);
        if (fs.existsSync(diskPath)) {
          const version = encodeURIComponent(parsed.updatedAt || row.updatedAt.toISOString());
          return {
            record: parsed,
            logoUrl: `/api/branding/logo?v=${version}`,
            isCustom: true,
            mimeType: parsed.mimeType || 'image/png',
            originalFilename: parsed.originalFilename || 'studio-logo',
            width: typeof parsed.width === 'number' ? parsed.width : null,
            height: typeof parsed.height === 'number' ? parsed.height : null,
            updatedAt: parsed.updatedAt || row.updatedAt.toISOString(),
          };
        }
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

async function createAppServer() {
  await fsp.mkdir(AUDIO_STORAGE_ROOT, { recursive: true });
  await fsp.mkdir(BRANDING_STORAGE_ROOT, { recursive: true });

  const app = express();
  app.set('trust proxy', 1);

  // Origin-validated CORS & preflight handling (no wildcard on authenticated routes)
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
          parsedOrigin.hostname.endsWith('.run.app')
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
          'Authorization, Content-Type'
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

  // Public Supabase Auth configuration (anon key only; never exposes service role key)
  app.get('/api/auth/config', (_req: Request, res: Response) => {
    try {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      const config = getPublicSupabaseConfig();

      if (!config.configured) {
        console.error(
          '[auth/config] Missing or invalid Supabase environment variables:',
          config.missing.join(', ')
        );
        res.status(500).json({
          configured: false,
          error:
            config.error ||
            'Supabase Auth environment variables are not configured on the server.',
          missing: config.missing,
        });
        return;
      }

      if (!config.serviceRoleConfigured) {
        console.warn(
          '[auth/config] SUPABASE_SERVICE_ROLE_KEY is not set; server verification is falling back to SUPABASE_ANON_KEY.'
        );
      }

      res.status(200).json({
        configured: true,
        url: config.url,
        anonKey: config.anonKey,
        serviceRoleConfigured: config.serviceRoleConfigured,
      });
    } catch (error) {
      console.error('[auth/config] Unexpected error reading Supabase config:', error);
      res.status(500).json({
        configured: false,
        error: 'Failed to read Supabase Auth configuration from server environment.',
      });
    }
  });

  // Public Studio Branding endpoints (used across Login page, Header, Dashboard, Favicon, Manifest)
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
        : DEFAULT_LOGO_DISK_PATH;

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
          : branding.width && branding.height && branding.width >= 512 && branding.height >= 512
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
    requireAuth,
    uploadRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      logoUpload.single('logo')(req, res, (err: unknown) => {
        if (err) {
          const message =
            err instanceof Error
              ? err.message
              : 'Invalid logo file upload.';
          res.status(400).json({ error: message });
          return;
        }
        next();
      });
    },
    async (req: AuthRequest, res: Response) => {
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

        // Read existing custom logo key before overwriting so we can clean up the old file
        const previousBranding = await getStoredBranding();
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

  app.delete(
    '/api/branding/logo',
    requireAuth,
    async (_req: AuthRequest, res: Response) => {
      try {
        const previousBranding = await getStoredBranding();
        await db.delete(appConfig).where(eq(appConfig.key, BRANDING_CONFIG_KEY));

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
    }
  );

  // Current user profile & dashboard summary
  app.get('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const [userProjects, userRecordings, userExports] = await Promise.all([
        db
          .select()
          .from(projects)
          .where(eq(projects.userId, profile.id))
          .orderBy(desc(projects.updatedAt)),
        db
          .select()
          .from(recordings)
          .where(eq(recordings.userId, profile.id))
          .orderBy(desc(recordings.createdAt)),
        db
          .select()
          .from(exportsTable)
          .where(eq(exportsTable.userId, profile.id))
          .orderBy(desc(exportsTable.createdAt))
          .limit(10),
      ]);

      res.json({
        profile,
        stats: {
          totalScripts: userProjects.length,
          totalRecordings: userRecordings.length,
          totalExports: userExports.length,
        },
        recentScripts: userProjects.slice(0, 6),
        processingHistory: userRecordings.slice(0, 8),
      });
    } catch (error) {
      console.error('Error loading dashboard profile:', error);
      res.status(500).json({ error: 'Unable to load dashboard data.' });
    }
  });

  app.patch('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const { displayName, preferredLanguage, themePreference } = req.body ?? {};
      const updates: Partial<typeof profiles.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (typeof displayName === 'string' && displayName.trim()) {
        updates.displayName = displayName.trim().slice(0, 80);
      }
      if (
        typeof preferredLanguage === 'string' &&
        ['auto', 'ml', 'en', 'mixed'].includes(preferredLanguage)
      ) {
        updates.preferredLanguage = preferredLanguage;
      }
      if (
        typeof themePreference === 'string' &&
        ['light', 'dark'].includes(themePreference)
      ) {
        updates.themePreference = themePreference;
      }

      const [updated] = await db
        .update(profiles)
        .set(updates)
        .where(eq(profiles.id, profile.id))
        .returning();

      res.json({ profile: updated });
    } catch (error) {
      console.error('Error updating profile:', error);
      res.status(500).json({ error: 'Unable to update settings.' });
    }
  });

  // List projects
  app.get('/api/projects', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const [userProjects, userTranscripts, userScenes, userRecordings] =
        await Promise.all([
          db
            .select()
            .from(projects)
            .where(eq(projects.userId, profile.id))
            .orderBy(desc(projects.updatedAt)),
          db
            .select({
              id: transcripts.id,
              projectId: transcripts.projectId,
              detectedLanguage: transcripts.detectedLanguage,
              wordCount: transcripts.wordCount,
            })
            .from(transcripts)
            .where(eq(transcripts.userId, profile.id)),
          db
            .select({ id: scenes.id, projectId: scenes.projectId })
            .from(scenes)
            .where(eq(scenes.userId, profile.id)),
          db
            .select({ id: recordings.id, projectId: recordings.projectId })
            .from(recordings)
            .where(eq(recordings.userId, profile.id)),
        ]);

      const enriched = userProjects.map((p) => {
        const t = userTranscripts.find((tr) => tr.projectId === p.id);
        const sCount = userScenes.filter((sc) => sc.projectId === p.id).length;
        const rCount = userRecordings.filter((rc) => rc.projectId === p.id).length;
        return {
          ...p,
          wordCount: t?.wordCount || 0,
          detectedLanguage: t?.detectedLanguage || p.languageMode,
          sceneCount: sCount,
          recordingCount: rCount,
        };
      });

      res.json({ projects: enriched });
    } catch (error) {
      console.error('Error listing projects:', error);
      res.status(500).json({ error: 'Unable to list projects.' });
    }
  });

  // Create project
  app.post('/api/projects', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const { title, description, languageMode, platformFormat } = req.body ?? {};
      const cleanTitle =
        typeof title === 'string' && title.trim()
          ? title.trim().slice(0, 120)
          : `Untitled Script ${new Date().toLocaleDateString('en-IN')}`;

      const [created] = await db
        .insert(projects)
        .values({
          userId: profile.id,
          title: cleanTitle,
          description:
            typeof description === 'string' ? description.trim().slice(0, 500) : '',
          languageMode:
            typeof languageMode === 'string' &&
            ['auto', 'ml', 'en', 'mixed'].includes(languageMode)
              ? languageMode
              : 'auto',
          platformFormat:
            typeof platformFormat === 'string' &&
            [
              'instagram_reels',
              'youtube_video',
              'youtube_shorts',
              'facebook_video',
              'educational_video',
              'promotional_video',
            ].includes(platformFormat)
              ? platformFormat
              : 'youtube_video',
          status: 'PENDING',
        })
        .returning();

      res.status(201).json({ project: created });
    } catch (error) {
      console.error('Error creating project:', error);
      res.status(500).json({ error: 'Unable to create project.' });
    }
  });

  // Get single project workspace
  app.get(
    '/api/projects/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const [project] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        const [
          projectRecordings,
          projectTranscripts,
          projectCorrections,
          projectScenes,
          projectExports,
        ] = await Promise.all([
          db
            .select()
            .from(recordings)
            .where(
              and(
                eq(recordings.projectId, projectId),
                eq(recordings.userId, profile.id)
              )
            )
            .orderBy(desc(recordings.createdAt)),
          db
            .select()
            .from(transcripts)
            .where(
              and(
                eq(transcripts.projectId, projectId),
                eq(transcripts.userId, profile.id)
              )
            )
            .orderBy(desc(transcripts.createdAt))
            .limit(1),
          db
            .select()
            .from(corrections)
            .where(
              and(
                eq(corrections.projectId, projectId),
                eq(corrections.userId, profile.id)
              )
            )
            .orderBy(asc(corrections.orderIndex)),
          db
            .select()
            .from(scenes)
            .where(
              and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id))
            )
            .orderBy(asc(scenes.sceneNumber)),
          db
            .select()
            .from(exportsTable)
            .where(
              and(
                eq(exportsTable.projectId, projectId),
                eq(exportsTable.userId, profile.id)
              )
            )
            .orderBy(desc(exportsTable.createdAt))
            .limit(20),
        ]);

        res.json({
          project,
          recordings: projectRecordings,
          transcript: projectTranscripts[0] || null,
          corrections: projectCorrections,
          scenes: projectScenes,
          exports: projectExports,
        });
      } catch (error) {
        console.error('Error loading project:', error);
        res.status(500).json({ error: 'Unable to load project workspace.' });
      }
    }
  );

  // Update project metadata
  app.patch(
    '/api/projects/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const { title, description, languageMode, platformFormat } = req.body ?? {};

        const updates: Partial<typeof projects.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (typeof title === 'string' && title.trim()) {
          updates.title = title.trim().slice(0, 120);
        }
        if (typeof description === 'string') {
          updates.description = description.trim().slice(0, 500);
        }
        if (
          typeof languageMode === 'string' &&
          ['auto', 'ml', 'en', 'mixed'].includes(languageMode)
        ) {
          updates.languageMode = languageMode;
        }
        if (
          typeof platformFormat === 'string' &&
          [
            'instagram_reels',
            'youtube_video',
            'youtube_shorts',
            'facebook_video',
            'educational_video',
            'promotional_video',
          ].includes(platformFormat)
        ) {
          updates.platformFormat = platformFormat;
        }

        const [updated] = await db
          .update(projects)
          .set(updates)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .returning();

        if (!updated) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }
        res.json({ project: updated });
      } catch (error) {
        console.error('Error updating project:', error);
        res.status(500).json({ error: 'Unable to update project.' });
      }
    }
  );

  // Securely delete project and associated audio files
  app.delete(
    '/api/projects/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;

        const projectRecordings = await db
          .select({ storageKey: recordings.storageKey })
          .from(recordings)
          .where(
            and(
              eq(recordings.projectId, projectId),
              eq(recordings.userId, profile.id)
            )
          );

        const deleted = await db
          .delete(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .returning();

        if (deleted.length === 0) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        await Promise.all([
          cancelScriptDeadlineReminders(profile.id, projectId),
          ...projectRecordings.map((r) => deleteAudioFileSafely(r.storageKey)),
        ]);

        res.json({ deleted: true });
      } catch (error) {
        console.error('Error deleting project:', error);
        res.status(500).json({ error: 'Unable to delete project.' });
      }
    }
  );

  // Accept / Reject script review & automatic 1-day-before 9:00 AM IST reminder scheduling
  app.patch(
    '/api/projects/:id/review',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const { status, selectedDate } = req.body ?? {};

        if (
          typeof status !== 'string' ||
          !['PENDING', 'ACCEPTED', 'REJECTED'].includes(status)
        ) {
          res.status(400).json({
            error: 'Status must be PENDING, ACCEPTED, or REJECTED.',
          });
          return;
        }

        const [existing] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!existing) {
          res.status(404).json({ error: 'Script not found.' });
          return;
        }

        if (status === 'REJECTED') {
          await cancelScriptDeadlineReminders(profile.id, projectId);
          const nextReminderStatus =
            existing.reminderStatus === 'scheduled' ? 'cancelled' : 'none';
          const [updated] = await db
            .update(projects)
            .set({
              status: 'REJECTED',
              selectedDate: null,
              reminderScheduledAt: null,
              reminderStatus: nextReminderStatus,
              updatedAt: new Date(),
            })
            .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
            .returning();

          res.json({ project: updated });
          return;
        }

        if (status === 'PENDING') {
          await cancelScriptDeadlineReminders(profile.id, projectId);
          const [updated] = await db
            .update(projects)
            .set({
              status: 'PENDING',
              selectedDate: null,
              reminderScheduledAt: null,
              reminderStatus: 'none',
              updatedAt: new Date(),
            })
            .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
            .returning();

          res.json({ project: updated });
          return;
        }

        // status === 'ACCEPTED'
        let nextDate = existing.selectedDate || null;
        if (selectedDate !== undefined && selectedDate !== null && selectedDate !== '') {
          if (!isValidDateStr(selectedDate)) {
            res.status(400).json({ error: 'Invalid completion date format.' });
            return;
          }
          const todayIst = getTodayKolkataDateStr();
          if (selectedDate <= todayIst) {
            res.status(400).json({
              error: 'Please select a future Completion / Submission Date.',
            });
            return;
          }
          nextDate = selectedDate;
        }

        let reminderScheduledAt: Date | null = existing.reminderScheduledAt || null;
        let reminderStatus = existing.reminderStatus || 'none';

        if (nextDate) {
          const scheduled = await scheduleScriptDeadlineReminder({
            userId: profile.id,
            projectId: existing.id,
            projectTitle: existing.title,
            selectedDate: nextDate,
          });
          reminderScheduledAt = scheduled.reminderScheduledAt;
          reminderStatus = scheduled.reminderStatus;
        } else {
          await cancelScriptDeadlineReminders(profile.id, projectId);
          reminderScheduledAt = null;
          reminderStatus = 'none';
        }

        const [updated] = await db
          .update(projects)
          .set({
            status: 'ACCEPTED',
            selectedDate: nextDate,
            reminderScheduledAt,
            reminderStatus,
            updatedAt: new Date(),
          })
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .returning();

        res.json({ project: updated });
      } catch (error) {
        console.error('Error updating script review status:', error);
        res.status(500).json({ error: 'Unable to update script review status.' });
      }
    }
  );

  // List reminders dedicated exclusively to My Scripts
  app.get(
    '/api/scripts/reminders',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const reminders = await listScriptReminders(profile.id);
        res.json({ reminders });
      } catch (error) {
        console.error('Error listing script reminders:', error);
        res.status(500).json({ error: 'Unable to load script reminders.' });
      }
    }
  );

  // List all recordings for the user
  app.get(
    '/api/recordings',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const rows = await db
          .select()
          .from(recordings)
          .where(eq(recordings.userId, profile.id))
          .orderBy(desc(recordings.createdAt));
        res.json({ recordings: rows });
      } catch (error) {
        console.error('Error listing recordings:', error);
        res.status(500).json({ error: 'Unable to list recordings.' });
      }
    }
  );

  // Upload or save recorded audio
  app.post(
    '/api/recordings',
    requireAuth,
    uploadRateLimiter,
    (req: AuthRequest, res: Response, next: NextFunction) => {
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
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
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
          (EXT_TO_CANONICAL_MIME[path.extname(file.originalname || '').toLowerCase()]
            ? path.extname(file.originalname || '').toLowerCase()
            : '.webm');
        const durationSeconds = Math.max(
          0,
          Number(req.body?.durationSeconds) || 0
        );
        const sourceType =
          req.body?.sourceType === 'microphone' ? 'microphone' : 'upload';
        const requestedTitle =
          typeof req.body?.title === 'string' && req.body.title.trim()
            ? req.body.title.trim().slice(0, 120)
            : file.originalname?.replace(/\.[^.]+$/, '') ||
              `Voice Note ${new Date().toLocaleTimeString('en-IN')}`;

        // Ensure target project exists or create a new one automatically
        let targetProjectId = sanitizeUuid(req.body?.projectId);
        if (targetProjectId) {
          const [owned] = await db
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, targetProjectId),
                eq(projects.userId, profile.id)
              )
            )
            .limit(1);
          if (!owned) {
            res.status(404).json({ error: 'Selected project not found.' });
            return;
          }
        } else {
          const languageMode =
            typeof req.body?.languageMode === 'string' &&
            ['auto', 'ml', 'en', 'mixed'].includes(req.body.languageMode)
              ? req.body.languageMode
              : 'auto';
          const platformFormat =
            typeof req.body?.platformFormat === 'string' &&
            [
              'instagram_reels',
              'youtube_video',
              'youtube_shorts',
              'facebook_video',
              'educational_video',
              'promotional_video',
            ].includes(req.body.platformFormat)
              ? req.body.platformFormat
              : 'youtube_video';
          const [createdProject] = await db
            .insert(projects)
            .values({
              userId: profile.id,
              title: requestedTitle,
              languageMode,
              platformFormat,
              status: 'PENDING',
            })
            .returning();
          targetProjectId = createdProject.id;
        }

        const fileUuid = crypto.randomUUID();
        const userDirRelative = profile.id;
        const storageKey = `${userDirRelative}/${fileUuid}${ext}`;
        const absoluteFilePath = resolveSafeAudioPath(storageKey);

        await fsp.mkdir(path.dirname(absoluteFilePath), { recursive: true });
        await fsp.writeFile(absoluteFilePath, file.buffer);

        const [createdRecording] = await db
          .insert(recordings)
          .values({
            userId: profile.id,
            projectId: targetProjectId,
            title: requestedTitle,
            sourceType,
            mimeType: baseMime,
            fileSizeBytes: file.size,
            durationSeconds,
            storageKey,
            originalFilename: file.originalname || `recording${ext}`,
            uploadStatus: 'uploaded',
            transcriptionStatus: 'pending',
            status: 'uploaded',
          })
          .returning();

        await db
          .update(projects)
          .set({ updatedAt: new Date() })
          .where(eq(projects.id, targetProjectId));

        if (sourceType === 'microphone') {
          const [existingTranscript] = await db
            .select({
              id: transcripts.id,
              recordingId: transcripts.recordingId,
            })
            .from(transcripts)
            .where(
              and(
                eq(transcripts.projectId, targetProjectId),
                eq(transcripts.userId, profile.id)
              )
            )
            .orderBy(desc(transcripts.createdAt))
            .limit(1);

          if (existingTranscript && !existingTranscript.recordingId) {
            await db
              .update(transcripts)
              .set({
                recordingId: createdRecording.id,
                updatedAt: new Date(),
              })
              .where(eq(transcripts.id, existingTranscript.id));
          }
        }

        res.status(201).json({
          recording: createdRecording,
          projectId: targetProjectId,
        });
      } catch (error) {
        console.error('Error saving recording:', error);
        res.status(500).json({ error: 'Unable to save audio recording.' });
      }
    }
  );

  // Stream recording audio securely with Range support
  app.get(
    '/api/recordings/:id/audio',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const recordingId = sanitizeUuid(req.params.id);
        if (!recordingId) {
          res.status(400).json({ error: 'Invalid recording ID.' });
          return;
        }
        const profile = req.profile!;
        const [recording] = await db
          .select()
          .from(recordings)
          .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, profile.id))
          )
          .limit(1);

        if (!recording) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }

        const filePath = resolveSafeAudioPath(recording.storageKey);
        if (!fs.existsSync(filePath)) {
          res.status(404).json({ error: 'Audio file no longer exists on storage.' });
          return;
        }

        const stat = await fsp.stat(filePath);
        const total = stat.size;
        if (total === 0) {
          res.status(404).json({ error: 'Recorded audio file is empty.' });
          return;
        }
        const safeMimeType = recording.mimeType || 'audio/wav';
        const range = req.headers.range;

        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
          if (Number.isNaN(start) || start >= total) {
            res.status(416).end();
            return;
          }
          const clampedEnd = Math.min(end, total - 1);
          const chunkSize = clampedEnd - start + 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${clampedEnd}/${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': safeMimeType,
          });
          fs.createReadStream(filePath, { start, end: clampedEnd }).pipe(res);
        } else {
          const headers: Record<string, string | number> = {
            'Content-Length': total,
            'Content-Type': safeMimeType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, no-store',
          };
          if (req.query.download === '1') {
            const extFallback = MIME_TO_EXT[safeMimeType] || '.wav';
            const rawOrig =
              recording.originalFilename || `${recording.title}${extFallback}`;
            const safeDownloadName =
              rawOrig.replace(/[^\w.\-\u0D00-\u0D7F ]/g, '_').trim() ||
              `voice_recording${extFallback}`;
            headers['Content-Disposition'] =
              `attachment; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`;
          }
          res.writeHead(200, headers);
          fs.createReadStream(filePath).pipe(res);
        }
      } catch (error) {
        console.error('Error streaming audio:', error);
        res.status(500).json({ error: 'Unable to stream audio.' });
      }
    }
  );

  // Securely delete recording & file
  app.delete(
    '/api/recordings/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const recordingId = sanitizeUuid(req.params.id);
        if (!recordingId) {
          res.status(400).json({ error: 'Invalid recording ID.' });
          return;
        }
        const profile = req.profile!;
        const [deleted] = await db
          .delete(recordings)
          .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, profile.id))
          )
          .returning();

        if (!deleted) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }

        await deleteAudioFileSafely(deleted.storageKey);
        res.json({ deleted: true });
      } catch (error) {
        console.error('Error deleting recording:', error);
        res.status(500).json({ error: 'Unable to delete recording.' });
      }
    }
  );

  // Get live upload & transcription status for a recording (used by async polling)
  app.get(
    '/api/recordings/:id/status',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const recordingId = sanitizeUuid(req.params.id);
        if (!recordingId) {
          res.status(400).json({ error: 'Invalid recording ID.' });
          return;
        }
        const profile = req.profile!;
        const [recording] = await db
          .select()
          .from(recordings)
          .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, profile.id))
          )
          .limit(1);

        if (!recording) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }

        const [transcript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, recording.projectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        res.json({
          recording,
          transcript: transcript || null,
          projectId: recording.projectId,
        });
      } catch (error) {
        console.error('Error fetching recording status:', error);
        res.status(500).json({ error: 'Unable to fetch transcription status.' });
      }
    }
  );

  // Transcribe audio recording -> stores immutable originalText + initial finalText/formattedText
  // Supports both synchronous completion and non-blocking async execution (async: true) with status polling
  app.post(
    '/api/recordings/:id/transcribe',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
      const recordingId = sanitizeUuid(req.params.id);
      if (!recordingId) {
        res.status(400).json({ error: 'Invalid recording ID.' });
        return;
      }
      const profile = req.profile!;

      try {
        const [recording] = await db
          .select()
          .from(recordings)
          .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, profile.id))
          )
          .limit(1);

        if (!recording) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }

        const [project] = await db
          .select()
          .from(projects)
          .where(
            and(
              eq(projects.id, recording.projectId),
              eq(projects.userId, profile.id)
            )
          )
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Parent project not found.' });
          return;
        }

        const filePath = resolveSafeAudioPath(recording.storageKey);
        if (!fs.existsSync(filePath)) {
          res.status(404).json({ error: 'Audio file missing from storage.' });
          return;
        }

        const mergeMode =
          req.body?.mergeMode === 'append' ? 'append' : 'replace';
        const existingTranscripts = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, project.id),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt));

        if (
          existingTranscripts.length > 0 &&
          mergeMode === 'replace' &&
          req.body?.confirmOverwrite !== true
        ) {
          res.status(409).json({
            error:
              'This project already has a transcript. Choose Append to preserve your text or Confirm Overwrite to replace it.',
          });
          return;
        }

        const languageHint =
          typeof req.body?.languageHint === 'string'
            ? req.body.languageHint
            : project.languageMode;

        const [markingRow] = await db
          .update(recordings)
          .set({
            status: 'transcribing',
            transcriptionStatus: 'transcribing',
            errorMessage: '',
            updatedAt: new Date(),
          })
          .where(eq(recordings.id, recording.id))
          .returning();

        const runJob = async () => {
          const transcription = await transcribeAudioFile({
            filePath,
            mimeType: recording.mimeType,
            fileSizeBytes: recording.fileSizeBytes,
            languageHint,
          });

          const newParagraphs = organizeIntoCleanParagraphs(
            transcription.originalText
          );
          let savedTranscript: typeof transcripts.$inferSelect;

          if (existingTranscripts.length > 0 && mergeMode === 'append') {
            const latest = existingTranscripts[0];
            const prevOriginal = (latest.originalText || '').trim();
            const prevFinal = (latest.finalText || '').trim();
            const prevFormatted = (
              latest.formattedText ||
              latest.finalText ||
              ''
            ).trim();

            const mergedOriginal = prevOriginal
              ? `${prevOriginal}\n\n${transcription.originalText}`
              : transcription.originalText;
            const mergedFinal = prevFinal
              ? `${prevFinal}\n\n${transcription.originalText}`
              : transcription.originalText;
            const mergedFormatted = prevFormatted
              ? `${prevFormatted}\n\n${newParagraphs}`
              : newParagraphs;

            const hasMl = /[\u0D00-\u0D7F]/.test(mergedFinal);
            const hasEn = /[A-Za-z]/.test(mergedFinal);
            const mergedLang =
              hasMl && hasEn ? 'mixed' : hasMl ? 'malayalam' : 'english';
            const mergedWordCount = mergedFinal
              .trim()
              .split(/\s+/)
              .filter(Boolean).length;

            const prevSegments = Array.isArray(latest.segmentsJson)
              ? latest.segmentsJson
              : [];
            const offset = prevSegments.length;
            const mergedSegments = [
              ...prevSegments,
              ...transcription.segments.map((seg, i) => ({
                ...seg,
                index: offset + i + 1,
              })),
            ];

            const [updatedRow] = await db
              .update(transcripts)
              .set({
                recordingId: recording.id,
                originalText: mergedOriginal,
                finalText: mergedFinal,
                formattedText: mergedFormatted,
                detectedLanguage: mergedLang,
                wordCount: mergedWordCount,
                segmentsJson: mergedSegments,
                updatedAt: new Date(),
              })
              .where(eq(transcripts.id, latest.id))
              .returning();
            savedTranscript = updatedRow;
          } else {
            if (existingTranscripts.length > 0) {
              await db
                .delete(transcripts)
                .where(
                  and(
                    eq(transcripts.projectId, project.id),
                    eq(transcripts.userId, profile.id)
                  )
                );
            }

            const [insertedRow] = await db
              .insert(transcripts)
              .values({
                userId: profile.id,
                projectId: project.id,
                recordingId: recording.id,
                originalText: transcription.originalText,
                finalText: transcription.originalText,
                formattedText: newParagraphs,
                scriptFormatType: 'narration',
                detectedLanguage: transcription.detectedLanguage,
                wordCount: transcription.wordCount,
                segmentsJson: transcription.segments,
              })
              .returning();
            savedTranscript = insertedRow;
          }

          const [updatedRecording] = await Promise.all([
            db
              .update(recordings)
              .set({
                uploadStatus: 'uploaded',
                transcriptionStatus: 'completed',
                status: 'transcribed',
                errorMessage: '',
                updatedAt: new Date(),
              })
              .where(eq(recordings.id, recording.id))
              .returning()
              .then((rows) => rows[0]),
            db
              .update(projects)
              .set({ updatedAt: new Date() })
              .where(eq(projects.id, project.id)),
          ]);

          return { transcript: savedTranscript, recording: updatedRecording };
        };

        let existingPromise = activeTranscriptionJobs.get(recording.id);
        if (!existingPromise) {
          existingPromise = runJob()
            .catch(async (jobErr: unknown) => {
              const message =
                jobErr instanceof Error
                  ? jobErr.message
                  : 'Transcription failed due to an AI provider error.';
              await db
                .update(recordings)
                .set({
                  status: 'error',
                  transcriptionStatus: 'error',
                  errorMessage: message.slice(0, 400),
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(recordings.id, recordingId),
                    eq(recordings.userId, profile.id)
                  )
                )
                .catch(() => undefined);
              throw jobErr;
            })
            .finally(() => {
              activeTranscriptionJobs.delete(recording.id);
            });
          activeTranscriptionJobs.set(recording.id, existingPromise);
        }

        if (req.body?.async === true) {
          // Detach safely for async polling so proxy timeouts never interrupt long audio transcription
          existingPromise.catch((err) => {
            console.error('Background transcription error:', err);
          });
          res.status(202).json({
            status: 'transcribing',
            recording: markingRow || recording,
            projectId: project.id,
          });
          return;
        }

        const result = (await existingPromise) as {
          transcript: typeof transcripts.$inferSelect;
          recording: typeof recordings.$inferSelect;
        };
        res.json(result);
      } catch (error: unknown) {
        const statusCode =
          error instanceof GeminiQuotaError ? 429 : 500;
        const message =
          error instanceof Error
            ? error.message
            : 'Transcription failed due to an AI provider error.';
        console.error('Transcription error:', error);
        res.status(statusCode).json({ error: message });
      }
    }
  );

  // Create or update a script transcript from manually typed text (no audio required)
  app.post(
    '/api/manual-script',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const {
          projectId: rawProjectId,
          title,
          languageMode,
          platformFormat,
          text,
          formattedText: rawFormattedText,
        } = req.body ?? {};

        if (typeof text !== 'string') {
          res.status(400).json({ error: 'Script text must be a string.' });
          return;
        }

        const trimmedText = text.trim();
        let targetProjectId = sanitizeUuid(rawProjectId);

        if (targetProjectId) {
          const [owned] = await db
            .select()
            .from(projects)
            .where(
              and(
                eq(projects.id, targetProjectId),
                eq(projects.userId, profile.id)
              )
            )
            .limit(1);

          if (!owned) {
            res.status(404).json({ error: 'Project not found.' });
            return;
          }
        } else {
          if (!trimmedText) {
            res.status(400).json({
              error: 'Please type your script text before saving.',
            });
            return;
          }
          const safeLang =
            typeof languageMode === 'string' &&
            ['auto', 'ml', 'en', 'mixed'].includes(languageMode)
              ? languageMode
              : 'auto';
          const safePlatform =
            typeof platformFormat === 'string' &&
            [
              'instagram_reels',
              'youtube_video',
              'youtube_shorts',
              'facebook_video',
              'educational_video',
              'promotional_video',
            ].includes(platformFormat)
              ? platformFormat
              : 'youtube_video';
          const fallbackTitle =
            typeof title === 'string' && title.trim()
              ? title.trim().slice(0, 120)
              : `Manual Script ${new Date().toLocaleDateString('en-IN')}`;

          const [createdProject] = await db
            .insert(projects)
            .values({
              userId: profile.id,
              title: fallbackTitle,
              languageMode: safeLang,
              platformFormat: safePlatform,
              status: 'PENDING',
            })
            .returning();
          targetProjectId = createdProject.id;
        }

        const hasMalayalam = /[\u0D00-\u0D7F]/.test(trimmedText);
        const hasEnglish = /[A-Za-z]/.test(trimmedText);
        const detectedLanguage =
          hasMalayalam && hasEnglish
            ? 'Mixed Malayalam + English'
            : hasMalayalam
              ? 'Malayalam'
              : hasEnglish
                ? 'English'
                : typeof languageMode === 'string'
                  ? languageMode
                  : 'auto';

        const words = trimmedText
          ? trimmedText.split(/\s+/).filter(Boolean).length
          : 0;
        const formatted =
          typeof rawFormattedText === 'string' && rawFormattedText.trim()
            ? normalizeFormattedScriptSpacing(rawFormattedText)
            : trimmedText
              ? organizeIntoCleanParagraphs(trimmedText)
              : '';

        const [existingTranscript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, targetProjectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        let savedTranscript: typeof transcripts.$inferSelect;
        if (existingTranscript) {
          const [updated] = await db
            .update(transcripts)
            .set({
              originalText: existingTranscript.recordingId
                ? existingTranscript.originalText
                : existingTranscript.originalText || trimmedText,
              finalText: trimmedText,
              formattedText: formatted,
              detectedLanguage,
              wordCount: words,
              updatedAt: new Date(),
            })
            .where(eq(transcripts.id, existingTranscript.id))
            .returning();
          savedTranscript = updated;
        } else {
          if (!trimmedText) {
            res.status(400).json({
              error: 'Please type your script text before saving.',
            });
            return;
          }
          const [inserted] = await db
            .insert(transcripts)
            .values({
              userId: profile.id,
              projectId: targetProjectId,
              recordingId: null,
              originalText: trimmedText,
              finalText: trimmedText,
              formattedText: formatted,
              scriptFormatType: 'narration',
              detectedLanguage,
              wordCount: words,
              segmentsJson: [],
            })
            .returning();
          savedTranscript = inserted;
        }

        await db
          .update(projects)
          .set({
            updatedAt: new Date(),
            ...(typeof title === 'string' && title.trim()
              ? { title: title.trim().slice(0, 120) }
              : {}),
          })
          .where(eq(projects.id, targetProjectId));

        res.json({
          projectId: targetProjectId,
          transcript: savedTranscript,
        });
      } catch (error) {
        console.error('Error saving manual script:', error);
        res.status(500).json({ error: 'Unable to save manual script.' });
      }
    }
  );

  // Update finalText / formattedText manually or restore original (originalText stays immutable)
  app.patch(
    '/api/transcripts/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const transcriptId = sanitizeUuid(req.params.id);
        if (!transcriptId) {
          res.status(400).json({ error: 'Invalid transcript ID.' });
          return;
        }
        const profile = req.profile!;
        const { finalText, formattedText, scriptFormatType, restoreOriginal } =
          req.body ?? {};

        const [existing] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.id, transcriptId),
              eq(transcripts.userId, profile.id)
            )
          )
          .limit(1);

        if (!existing) {
          res.status(404).json({ error: 'Transcript not found.' });
          return;
        }

        const validFormatTypes = new Set<ScriptFormatType>([
          'narration',
          'dialogue',
          'video_script',
          'educational',
          'promotional',
        ]);

        const nextFinal =
          restoreOriginal === true
            ? existing.originalText
            : typeof finalText === 'string'
              ? finalText
              : existing.finalText;

        const nextFormatted =
          restoreOriginal === true
            ? organizeIntoCleanParagraphs(existing.originalText)
            : typeof formattedText === 'string'
              ? normalizeFormattedScriptSpacing(formattedText)
              : existing.formattedText;

        const nextFormatType =
          restoreOriginal === true
            ? 'narration'
            : typeof scriptFormatType === 'string' &&
                validFormatTypes.has(scriptFormatType as ScriptFormatType)
              ? scriptFormatType
              : existing.scriptFormatType;

        const textForMetrics = (nextFinal || nextFormatted || '').trim();
        const nextWordCount = textForMetrics
          ? textForMetrics.split(/\s+/).filter(Boolean).length
          : 0;
        const hasMl = /[\u0D00-\u0D7F]/.test(textForMetrics);
        const hasEn = /[A-Za-z]/.test(textForMetrics);
        const nextDetectedLang =
          hasMl && hasEn
            ? 'Mixed Malayalam + English'
            : hasMl
              ? 'Malayalam'
              : hasEn
                ? 'English'
                : existing.detectedLanguage;

        const [updated] = await db
          .update(transcripts)
          .set({
            finalText: nextFinal,
            formattedText: nextFormatted,
            scriptFormatType: nextFormatType,
            wordCount: nextWordCount,
            detectedLanguage: nextDetectedLang,
            updatedAt: new Date(),
          })
          .where(eq(transcripts.id, existing.id))
          .returning();

        await db
          .update(projects)
          .set({ updatedAt: new Date() })
          .where(eq(projects.id, existing.projectId));

        if (restoreOriginal === true) {
          await db
            .update(corrections)
            .set({ status: 'pending', updatedAt: new Date() })
            .where(
              and(
                eq(corrections.transcriptId, existing.id),
                eq(corrections.userId, profile.id)
              )
            );
        }

        res.json({ transcript: updated });
      } catch (error) {
        console.error('Error updating transcript:', error);
        res.status(500).json({ error: 'Unable to update script.' });
      }
    }
  );

  // Format script professionally (paragraphs, dialogue, optional scenes/headings without altering perspective)
  app.post(
    '/api/projects/:id/format',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const bodyText =
          typeof req.body?.text === 'string' ? req.body.text.trim() : '';

        const [project] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        let [transcript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, projectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        if (!transcript) {
          if (!bodyText) {
            res
              .status(400)
              .json({ error: 'Please type or dictate script text before formatting.' });
            return;
          }
          const [inserted] = await db
            .insert(transcripts)
            .values({
              userId: profile.id,
              projectId,
              recordingId: null,
              originalText: bodyText,
              finalText: bodyText,
              formattedText: organizeIntoCleanParagraphs(bodyText),
              scriptFormatType: 'narration',
              detectedLanguage: project.languageMode,
              wordCount: bodyText.split(/\s+/).filter(Boolean).length,
              segmentsJson: [],
            })
            .returning();
          transcript = inserted;
        }

        const sourceForFormatting =
          req.body?.useOriginal === true
            ? transcript.originalText
            : bodyText ||
              transcript.finalText ||
              transcript.formattedText ||
              transcript.originalText;

        if (!sourceForFormatting || !sourceForFormatting.trim()) {
          res
            .status(400)
            .json({ error: 'Please type or dictate script text before formatting.' });
          return;
        }

        const trimmedSource = sourceForFormatting.trim();
        const hasMl = /[\u0D00-\u0D7F]/.test(trimmedSource);
        const hasEn = /[A-Za-z]/.test(trimmedSource);
        const nextDetectedLang =
          hasMl && hasEn
            ? 'Mixed Malayalam + English'
            : hasMl
              ? 'Malayalam'
              : hasEn
                ? 'English'
                : transcript.detectedLanguage || project.languageMode;

        const formatted = await formatProfessionalScript({
          text: trimmedSource,
          languageMode: nextDetectedLang,
          platformFormat: project.platformFormat,
        });

        const finalWords = (formatted.formattedText || trimmedSource)
          .trim()
          .split(/\s+/)
          .filter(Boolean).length;

        const [updatedTranscript] = await db
          .update(transcripts)
          .set({
            finalText: bodyText ? bodyText : transcript.finalText || trimmedSource,
            formattedText: formatted.formattedText,
            scriptFormatType: formatted.detectedFormat,
            detectedLanguage: nextDetectedLang,
            wordCount: finalWords,
            updatedAt: new Date(),
          })
          .where(eq(transcripts.id, transcript.id))
          .returning();

        await db
          .update(projects)
          .set({ updatedAt: new Date() })
          .where(eq(projects.id, projectId));

        res.json({
          transcript: updatedTranscript,
          detectedFormat: formatted.detectedFormat,
          blocks: formatted.blocks,
        });
      } catch (error) {
        if (error instanceof GeminiQuotaError) {
          res.status(429).json({ error: error.message, code: 'QUOTA_EXCEEDED' });
          return;
        }
        if (error instanceof GeminiApiError) {
          res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
          return;
        }
        console.error('Error formatting professional script:', error);
        const detail =
          error instanceof Error && error.message
            ? error.message
            : 'Unexpected server error while formatting script.';
        res.status(500).json({ error: detail });
      }
    }
  );

  // Generate lossless proofreading suggestions
  app.post(
    '/api/projects/:id/proofread',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;

        const [project] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        const [transcript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, projectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        if (!transcript) {
          res
            .status(400)
            .json({ error: 'Please transcribe an audio recording first.' });
          return;
        }

        const proofreadSource =
          transcript.originalText ||
          transcript.finalText ||
          transcript.formattedText;

        if (!proofreadSource.trim()) {
          res
            .status(400)
            .json({ error: 'Please type or dictate script text first.' });
          return;
        }

        const suggestions = await generateProofreadCorrections(
          proofreadSource,
          transcript.detectedLanguage
        );

        // Replace pending/previous corrections for this transcript cleanly
        await db
          .delete(corrections)
          .where(
            and(
              eq(corrections.transcriptId, transcript.id),
              eq(corrections.userId, profile.id)
            )
          );

        let inserted: typeof corrections.$inferSelect[] = [];
        if (suggestions.length > 0) {
          inserted = await db
            .insert(corrections)
            .values(
              suggestions.map((s, idx) => ({
                userId: profile.id,
                projectId: project.id,
                transcriptId: transcript.id,
                orderIndex: idx,
                category: s.category,
                originalSnippet: s.originalSnippet,
                suggestedSnippet: s.suggestedSnippet,
                reason: s.reason,
                isUncertain: s.isUncertain,
                status: 'pending',
              }))
            )
            .returning();
        }

        // Reset finalText to proofreadSource until user accepts specific corrections
        const [updatedTranscript] = await db
          .update(transcripts)
          .set({ finalText: proofreadSource, updatedAt: new Date() })
          .where(eq(transcripts.id, transcript.id))
          .returning();

        await db
          .update(projects)
          .set({ updatedAt: new Date() })
          .where(eq(projects.id, project.id));

        res.json({
          corrections: inserted,
          transcript: updatedTranscript,
        });
      } catch (error) {
        if (error instanceof GeminiQuotaError) {
          res.status(429).json({ error: error.message });
          return;
        }
        console.error('Error proofreading transcript:', error);
        res.status(500).json({ error: 'Unable to generate proofreading suggestions.' });
      }
    }
  );

  // Accept or reject single correction
  app.patch(
    '/api/corrections/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const correctionId = sanitizeUuid(req.params.id);
        if (!correctionId) {
          res.status(400).json({ error: 'Invalid correction ID.' });
          return;
        }
        const profile = req.profile!;
        const { status } = req.body ?? {};
        if (!['pending', 'accepted', 'rejected'].includes(status)) {
          res.status(400).json({ error: 'Invalid correction status.' });
          return;
        }

        const [updatedCorrection] = await db
          .update(corrections)
          .set({ status, updatedAt: new Date() })
          .where(
            and(
              eq(corrections.id, correctionId),
              eq(corrections.userId, profile.id)
            )
          )
          .returning();

        if (!updatedCorrection) {
          res.status(404).json({ error: 'Correction not found.' });
          return;
        }

        const [transcript] = await db
          .select()
          .from(transcripts)
          .where(eq(transcripts.id, updatedCorrection.transcriptId))
          .limit(1);

        if (!transcript) {
          res.status(404).json({ error: 'Transcript not found.' });
          return;
        }

        const allCorrections = await db
          .select()
          .from(corrections)
          .where(eq(corrections.transcriptId, transcript.id))
          .orderBy(asc(corrections.orderIndex));

        const nextFinal = applyAcceptedCorrections(
          transcript.originalText,
          allCorrections
        );

        const [updatedTranscript] = await db
          .update(transcripts)
          .set({ finalText: nextFinal, updatedAt: new Date() })
          .where(eq(transcripts.id, transcript.id))
          .returning();

        res.json({
          correction: updatedCorrection,
          corrections: allCorrections,
          transcript: updatedTranscript,
        });
      } catch (error) {
        console.error('Error updating correction:', error);
        res.status(500).json({ error: 'Unable to apply correction.' });
      }
    }
  );

  // Bulk accept / reject / restore original
  app.post(
    '/api/projects/:id/corrections/bulk',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const { action } = req.body ?? {};
        if (!['accept_all', 'reject_all', 'restore_original'].includes(action)) {
          res.status(400).json({ error: 'Invalid bulk action.' });
          return;
        }

        const [transcript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, projectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        if (!transcript) {
          res.status(404).json({ error: 'Transcript not found.' });
          return;
        }

        if (action === 'accept_all') {
          // Only auto-accept non-uncertain corrections
          await db
            .update(corrections)
            .set({ status: 'accepted', updatedAt: new Date() })
            .where(
              and(
                eq(corrections.transcriptId, transcript.id),
                eq(corrections.userId, profile.id),
                eq(corrections.isUncertain, false)
              )
            );
        } else if (action === 'reject_all') {
          await db
            .update(corrections)
            .set({ status: 'rejected', updatedAt: new Date() })
            .where(
              and(
                eq(corrections.transcriptId, transcript.id),
                eq(corrections.userId, profile.id)
              )
            );
        } else {
          await db
            .update(corrections)
            .set({ status: 'pending', updatedAt: new Date() })
            .where(
              and(
                eq(corrections.transcriptId, transcript.id),
                eq(corrections.userId, profile.id)
              )
            );
        }

        const allCorrections = await db
          .select()
          .from(corrections)
          .where(eq(corrections.transcriptId, transcript.id))
          .orderBy(asc(corrections.orderIndex));

        const nextFinal =
          action === 'restore_original'
            ? transcript.originalText
            : applyAcceptedCorrections(transcript.originalText, allCorrections);

        const nextFormatted =
          action === 'restore_original'
            ? organizeIntoCleanParagraphs(transcript.originalText)
            : transcript.formattedText
              ? transcript.formattedText
              : organizeIntoCleanParagraphs(nextFinal);

        const [updatedTranscript] = await db
          .update(transcripts)
          .set({
            finalText: nextFinal,
            formattedText: nextFormatted,
            ...(action === 'restore_original'
              ? { scriptFormatType: 'narration' }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(transcripts.id, transcript.id))
          .returning();

        res.json({
          corrections: allCorrections,
          transcript: updatedTranscript,
        });
      } catch (error) {
        console.error('Error applying bulk corrections:', error);
        res.status(500).json({ error: 'Unable to update corrections.' });
      }
    }
  );

  // Generate AI scenes from final script
  app.post(
    '/api/projects/:id/scenes/generate',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const platformFormatOverride =
          typeof req.body?.platformFormat === 'string'
            ? req.body.platformFormat
            : undefined;

        const [project] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        const [transcript] = await db
          .select()
          .from(transcripts)
          .where(
            and(
              eq(transcripts.projectId, projectId),
              eq(transcripts.userId, profile.id)
            )
          )
          .orderBy(desc(transcripts.createdAt))
          .limit(1);

        if (!transcript) {
          res
            .status(400)
            .json({ error: 'Please transcribe an audio recording first.' });
          return;
        }

        const activeFormat = platformFormatOverride || project.platformFormat;
        if (platformFormatOverride && platformFormatOverride !== project.platformFormat) {
          await db
            .update(projects)
            .set({ platformFormat: platformFormatOverride, updatedAt: new Date() })
            .where(eq(projects.id, project.id));
        }

        const generated = await generateScenesFromScript(
          transcript.finalText || transcript.originalText,
          activeFormat
        );

        await db
          .delete(scenes)
          .where(and(eq(scenes.projectId, project.id), eq(scenes.userId, profile.id)));

        const inserted = await db
          .insert(scenes)
          .values(
            generated.map((s) => ({
              userId: profile.id,
              projectId: project.id,
              sceneNumber: s.sceneNumber,
              title: s.title,
              location: s.location || '',
              timeOfDay: s.timeOfDay || '',
              originalDialogue: s.originalDialogue,
              voiceOver: s.voiceOver,
              visualSuggestion: s.visualSuggestion,
              onScreenText: s.onScreenText,
              sceneDescription: s.sceneDescription,
              platformNotes: s.platformNotes,
              durationEstimateSeconds: s.durationEstimateSeconds,
            }))
          )
          .returning();

        await db
          .update(projects)
          .set({ updatedAt: new Date() })
          .where(eq(projects.id, project.id));

        res.json({ scenes: inserted });
      } catch (error) {
        if (error instanceof GeminiQuotaError) {
          res.status(429).json({ error: error.message });
          return;
        }
        console.error('Error generating scenes:', error);
        res.status(500).json({ error: 'Unable to separate script into scenes.' });
      }
    }
  );

  // Manual Add Scene
  app.post(
    '/api/projects/:id/scenes',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const [project] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        const existingScenes = await db
          .select()
          .from(scenes)
          .where(and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id)))
          .orderBy(asc(scenes.sceneNumber));

        const nextNumber = existingScenes.length + 1;
        const body = req.body ?? {};
        const [created] = await db
          .insert(scenes)
          .values({
            userId: profile.id,
            projectId,
            sceneNumber: nextNumber,
            title:
              typeof body.title === 'string' && body.title.trim()
                ? body.title.trim()
                : `Scene ${nextNumber}`,
            location: typeof body.location === 'string' ? body.location.trim() : '',
            timeOfDay:
              typeof body.timeOfDay === 'string' ? body.timeOfDay.trim() : '',
            originalDialogue:
              typeof body.originalDialogue === 'string' ? body.originalDialogue : '',
            voiceOver: typeof body.voiceOver === 'string' ? body.voiceOver : '',
            visualSuggestion:
              typeof body.visualSuggestion === 'string' ? body.visualSuggestion : '',
            onScreenText:
              typeof body.onScreenText === 'string' ? body.onScreenText : '',
            sceneDescription:
              typeof body.sceneDescription === 'string' ? body.sceneDescription : '',
            platformNotes:
              typeof body.platformNotes === 'string' ? body.platformNotes : '',
            durationEstimateSeconds:
              typeof body.durationEstimateSeconds === 'number' &&
              body.durationEstimateSeconds > 0
                ? Math.round(body.durationEstimateSeconds)
                : 15,
          })
          .returning();

        res.status(201).json({ scene: created });
      } catch (error) {
        console.error('Error adding scene:', error);
        res.status(500).json({ error: 'Unable to add scene.' });
      }
    }
  );

  // Manual Edit Scene
  app.patch(
    '/api/scenes/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const sceneId = sanitizeUuid(req.params.id);
        if (!sceneId) {
          res.status(400).json({ error: 'Invalid scene ID.' });
          return;
        }
        const profile = req.profile!;
        const body = req.body ?? {};
        const updates: Partial<typeof scenes.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (typeof body.title === 'string') updates.title = body.title.trim() || 'Scene';
        if (typeof body.location === 'string')
          updates.location = body.location.trim();
        if (typeof body.timeOfDay === 'string')
          updates.timeOfDay = body.timeOfDay.trim();
        if (typeof body.originalDialogue === 'string')
          updates.originalDialogue = body.originalDialogue;
        if (typeof body.voiceOver === 'string') updates.voiceOver = body.voiceOver;
        if (typeof body.visualSuggestion === 'string')
          updates.visualSuggestion = body.visualSuggestion;
        if (typeof body.onScreenText === 'string')
          updates.onScreenText = body.onScreenText;
        if (typeof body.sceneDescription === 'string')
          updates.sceneDescription = body.sceneDescription;
        if (typeof body.platformNotes === 'string')
          updates.platformNotes = body.platformNotes;
        if (
          typeof body.durationEstimateSeconds === 'number' &&
          body.durationEstimateSeconds > 0
        ) {
          updates.durationEstimateSeconds = Math.round(body.durationEstimateSeconds);
        }

        const [updated] = await db
          .update(scenes)
          .set(updates)
          .where(and(eq(scenes.id, sceneId), eq(scenes.userId, profile.id)))
          .returning();

        if (!updated) {
          res.status(404).json({ error: 'Scene not found.' });
          return;
        }
        res.json({ scene: updated });
      } catch (error) {
        console.error('Error updating scene:', error);
        res.status(500).json({ error: 'Unable to update scene.' });
      }
    }
  );

  // Delete Scene & renumber
  app.delete(
    '/api/scenes/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const sceneId = sanitizeUuid(req.params.id);
        if (!sceneId) {
          res.status(400).json({ error: 'Invalid scene ID.' });
          return;
        }
        const profile = req.profile!;
        const [deleted] = await db
          .delete(scenes)
          .where(and(eq(scenes.id, sceneId), eq(scenes.userId, profile.id)))
          .returning();

        if (!deleted) {
          res.status(404).json({ error: 'Scene not found.' });
          return;
        }

        const remaining = await db
          .select()
          .from(scenes)
          .where(
            and(
              eq(scenes.projectId, deleted.projectId),
              eq(scenes.userId, profile.id)
            )
          )
          .orderBy(asc(scenes.sceneNumber));

        for (let i = 0; i < remaining.length; i++) {
          if (remaining[i].sceneNumber !== i + 1) {
            await db
              .update(scenes)
              .set({ sceneNumber: i + 1, updatedAt: new Date() })
              .where(eq(scenes.id, remaining[i].id));
            remaining[i].sceneNumber = i + 1;
          }
        }

        res.json({ scenes: remaining });
      } catch (error) {
        console.error('Error deleting scene:', error);
        res.status(500).json({ error: 'Unable to delete scene.' });
      }
    }
  );

  // Reorder scenes
  app.post(
    '/api/projects/:id/scenes/reorder',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const orderedIds: unknown = req.body?.orderedIds;
        if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
          res.status(400).json({ error: 'orderedIds array is required.' });
          return;
        }

        for (let i = 0; i < orderedIds.length; i++) {
          const sid = sanitizeUuid(orderedIds[i]);
          if (!sid) continue;
          await db
            .update(scenes)
            .set({ sceneNumber: i + 1, updatedAt: new Date() })
            .where(
              and(
                eq(scenes.id, sid),
                eq(scenes.projectId, projectId),
                eq(scenes.userId, profile.id)
              )
            );
        }

        const updated = await db
          .select()
          .from(scenes)
          .where(and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id)))
          .orderBy(asc(scenes.sceneNumber));

        res.json({ scenes: updated });
      } catch (error) {
        console.error('Error reordering scenes:', error);
        res.status(500).json({ error: 'Unable to reorder scenes.' });
      }
    }
  );

  // Merge scene with the next scene
  app.post(
    '/api/projects/:id/scenes/merge',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        const primaryId = sanitizeUuid(req.body?.primarySceneId);
        const secondaryId = sanitizeUuid(req.body?.secondarySceneId);
        if (!projectId || !primaryId || !secondaryId) {
          res.status(400).json({ error: 'Valid scene IDs are required.' });
          return;
        }
        const profile = req.profile!;

        const all = await db
          .select()
          .from(scenes)
          .where(and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id)))
          .orderBy(asc(scenes.sceneNumber));

        const primary = all.find((s) => s.id === primaryId);
        const secondary = all.find((s) => s.id === secondaryId);
        if (!primary || !secondary) {
          res.status(404).json({ error: 'Scenes not found.' });
          return;
        }

        await db
          .update(scenes)
          .set({
            location: Array.from(
              new Set([primary.location, secondary.location].filter(Boolean))
            ).join(' / '),
            timeOfDay: primary.timeOfDay || secondary.timeOfDay || '',
            originalDialogue: [primary.originalDialogue, secondary.originalDialogue]
              .filter(Boolean)
              .join('\n\n'),
            voiceOver: [primary.voiceOver, secondary.voiceOver]
              .filter(Boolean)
              .join(' | '),
            visualSuggestion: [primary.visualSuggestion, secondary.visualSuggestion]
              .filter(Boolean)
              .join(' | '),
            onScreenText: [primary.onScreenText, secondary.onScreenText]
              .filter(Boolean)
              .join(' / '),
            sceneDescription: [primary.sceneDescription, secondary.sceneDescription]
              .filter(Boolean)
              .join(' '),
            durationEstimateSeconds:
              primary.durationEstimateSeconds + secondary.durationEstimateSeconds,
            updatedAt: new Date(),
          })
          .where(eq(scenes.id, primary.id));

        await db.delete(scenes).where(eq(scenes.id, secondary.id));

        const remaining = await db
          .select()
          .from(scenes)
          .where(and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id)))
          .orderBy(asc(scenes.sceneNumber));

        for (let i = 0; i < remaining.length; i++) {
          if (remaining[i].sceneNumber !== i + 1) {
            await db
              .update(scenes)
              .set({ sceneNumber: i + 1, updatedAt: new Date() })
              .where(eq(scenes.id, remaining[i].id));
            remaining[i].sceneNumber = i + 1;
          }
        }

        res.json({ scenes: remaining });
      } catch (error) {
        console.error('Error merging scenes:', error);
        res.status(500).json({ error: 'Unable to merge scenes.' });
      }
    }
  );

  // Split a scene into two
  app.post(
    '/api/scenes/:id/split',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const sceneId = sanitizeUuid(req.params.id);
        if (!sceneId) {
          res.status(400).json({ error: 'Invalid scene ID.' });
          return;
        }
        const profile = req.profile!;
        const [target] = await db
          .select()
          .from(scenes)
          .where(and(eq(scenes.id, sceneId), eq(scenes.userId, profile.id)))
          .limit(1);

        if (!target) {
          res.status(404).json({ error: 'Scene not found.' });
          return;
        }

        const splitIndex =
          typeof req.body?.splitIndex === 'number' ? req.body.splitIndex : -1;
        const text = target.originalDialogue.trim();

        let partA = '';
        let partB = '';
        if (splitIndex > 0 && splitIndex < text.length) {
          partA = text.slice(0, splitIndex).trim();
          partB = text.slice(splitIndex).trim();
        } else {
          // Split cleanly at midpoint sentence/newline boundary
          const mid = Math.floor(text.length / 2);
          const breakIdx = text.indexOf(' ', mid);
          const cut = breakIdx !== -1 ? breakIdx : mid;
          partA = text.slice(0, cut).trim();
          partB = text.slice(cut).trim();
        }

        if (!partA || !partB) {
          res
            .status(400)
            .json({ error: 'Scene dialogue is too short to split.' });
          return;
        }

        const all = await db
          .select()
          .from(scenes)
          .where(
            and(
              eq(scenes.projectId, target.projectId),
              eq(scenes.userId, profile.id)
            )
          )
          .orderBy(asc(scenes.sceneNumber));

        // Shift subsequent scenes down by 1
        for (const s of all) {
          if (s.sceneNumber > target.sceneNumber) {
            await db
              .update(scenes)
              .set({ sceneNumber: s.sceneNumber + 1, updatedAt: new Date() })
              .where(eq(scenes.id, s.id));
          }
        }

        const halfDuration = Math.max(
          5,
          Math.round(target.durationEstimateSeconds / 2)
        );
        await db
          .update(scenes)
          .set({
            originalDialogue: partA,
            durationEstimateSeconds: halfDuration,
            updatedAt: new Date(),
          })
          .where(eq(scenes.id, target.id));

        await db.insert(scenes).values({
          userId: profile.id,
          projectId: target.projectId,
          sceneNumber: target.sceneNumber + 1,
          title: `${target.title} (Part 2)`,
          location: target.location || '',
          timeOfDay: target.timeOfDay || '',
          originalDialogue: partB,
          voiceOver: target.voiceOver,
          visualSuggestion: target.visualSuggestion,
          onScreenText: '',
          sceneDescription: target.sceneDescription,
          platformNotes: target.platformNotes,
          durationEstimateSeconds: halfDuration,
        });

        const updated = await db
          .select()
          .from(scenes)
          .where(
            and(
              eq(scenes.projectId, target.projectId),
              eq(scenes.userId, profile.id)
            )
          )
          .orderBy(asc(scenes.sceneNumber));

        res.json({ scenes: updated });
      } catch (error) {
        console.error('Error splitting scene:', error);
        res.status(500).json({ error: 'Unable to split scene.' });
      }
    }
  );

  // Export DOCX or TXT & record export history
  app.post(
    '/api/projects/:id/export',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const projectId = sanitizeUuid(req.params.id);
        if (!projectId) {
          res.status(400).json({ error: 'Invalid project ID.' });
          return;
        }
        const profile = req.profile!;
        const format = req.body?.format;
        const scope = req.body?.scope as ExportScope;

        if (!['docx', 'txt', 'pdf'].includes(format)) {
          res.status(400).json({ error: 'Unsupported export format.' });
          return;
        }
        if (
          ![
            'original',
            'corrected',
            'formatted',
            'scene_wise',
            'complete',
          ].includes(scope)
        ) {
          res.status(400).json({ error: 'Invalid export scope.' });
          return;
        }

        const [project] = await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, profile.id)))
          .limit(1);

        if (!project) {
          res.status(404).json({ error: 'Project not found.' });
          return;
        }

        const [projectTranscripts, projectScenes] = await Promise.all([
          db
            .select()
            .from(transcripts)
            .where(
              and(
                eq(transcripts.projectId, projectId),
                eq(transcripts.userId, profile.id)
              )
            )
            .orderBy(desc(transcripts.createdAt))
            .limit(1),
          db
            .select()
            .from(scenes)
            .where(
              and(eq(scenes.projectId, projectId), eq(scenes.userId, profile.id))
            )
            .orderBy(asc(scenes.sceneNumber)),
        ]);

        const transcript = projectTranscripts[0];
        const baseName = sanitizeFilename(project.title);
        const filename = `${baseName}_${scope}.${format}`;

        await db.insert(exportsTable).values({
          userId: profile.id,
          projectId: project.id,
          format,
          exportScope: scope,
          filename,
        });

        const payload = {
          projectTitle: project.title,
          platformFormat: project.platformFormat,
          detectedLanguage: transcript?.detectedLanguage || project.languageMode,
          originalText: transcript?.originalText || '',
          finalText: transcript?.finalText || transcript?.originalText || '',
          formattedText:
            transcript?.formattedText ||
            transcript?.finalText ||
            transcript?.originalText ||
            '',
          scriptFormatType: transcript?.scriptFormatType || 'narration',
          scenes: projectScenes,
          scope,
        };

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

        // For PDF, return structured export payload so browser renders Malayalam Unicode via HarfBuzz + Noto Sans Malayalam into PDF
        res.json({
          filename,
          payload,
        });
      } catch (error) {
        console.error('Error exporting script:', error);
        res.status(500).json({ error: 'Unable to export script.' });
      }
    }
  );

  // --- WEB PUSH & MY WORK ROUTES ---

  app.get(
    '/api/push/vapid-public-key',
    requireAuth,
    async (_req: AuthRequest, res: Response) => {
      try {
        const { publicKey } = await ensureVapidKeys();
        res.json({ publicKey });
      } catch (error) {
        console.error('Error fetching VAPID public key:', error);
        res.status(500).json({ error: 'Unable to initialize push notifications.' });
      }
    }
  );

  app.get(
    '/api/push/status',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const subs = await db
          .select({
            id: pushSubscriptions.id,
            endpoint: pushSubscriptions.endpoint,
            isActive: pushSubscriptions.isActive,
            lastError: pushSubscriptions.lastError,
            updatedAt: pushSubscriptions.updatedAt,
          })
          .from(pushSubscriptions)
          .where(
            and(
              eq(pushSubscriptions.userId, profile.id),
              eq(pushSubscriptions.isActive, true)
            )
          );
        res.json({
          activeSubscriptions: subs.length,
          subscriptions: subs,
        });
      } catch (error) {
        console.error('Error getting push status:', error);
        res.status(500).json({ error: 'Unable to load push notification status.' });
      }
    }
  );

  app.post(
    '/api/push/subscribe',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const sub = req.body?.subscription;
        if (
          !sub ||
          typeof sub.endpoint !== 'string' ||
          !sub.keys ||
          typeof sub.keys.p256dh !== 'string' ||
          typeof sub.keys.auth !== 'string'
        ) {
          res.status(400).json({ error: 'Invalid push subscription object.' });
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

        const saved = await upsertPushSubscription(
          profile.id,
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          },
          String(req.headers['user-agent'] || '')
        );

        res.status(201).json({ subscriptionId: saved.id, isActive: saved.isActive });
      } catch (error) {
        console.error('Error saving push subscription:', error);
        res.status(500).json({ error: 'Unable to register push notifications.' });
      }
    }
  );

  app.post(
    '/api/push/unsubscribe',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const endpoint = req.body?.endpoint;
        if (typeof endpoint !== 'string' || !endpoint) {
          res.status(400).json({ error: 'Push endpoint is required.' });
          return;
        }
        await deactivatePushSubscription(profile.id, endpoint);
        res.json({ unsubscribed: true });
      } catch (error) {
        console.error('Error unsubscribing push:', error);
        res.status(500).json({ error: 'Unable to unsubscribe push notifications.' });
      }
    }
  );

  app.post(
    '/api/push/test',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const profile = req.profile!;
        const result = await sendPushPayloadToUser(profile.id, {
          title: 'Scripto',
          body: 'Push notifications are active on this device.',
          url: '/?section=scripts&tab=work',
          tag: `test-${Date.now()}`,
        });
        if (result.sentCount === 0) {
          res.status(400).json({
            error:
              result.errors[0] ||
              'No active browser push subscription found. Click Enable Notifications first.',
          });
          return;
        }
        res.json({ sentCount: result.sentCount });
      } catch (error) {
        console.error('Error sending test push:', error);
        res.status(500).json({ error: 'Unable to send test notification.' });
      }
    }
  );

  // List work tasks and their dedicated work_reminders delivery statuses (completely isolated from My Scripts)
  app.get('/api/work', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const [tasks, taskReminders] = await Promise.all([
        db
          .select()
          .from(workTasks)
          .where(eq(workTasks.userId, profile.id))
          .orderBy(asc(workTasks.status), asc(workTasks.dueAt)),
        listWorkReminders(profile.id),
      ]);

      res.json({ tasks, notifications: taskReminders });
    } catch (error) {
      console.error('Error loading work tasks:', error);
      res.status(500).json({ error: 'Unable to load My Work tasks.' });
    }
  });

  // Create work task + schedule reminders in Asia/Kolkata
  app.post('/api/work', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const profile = req.profile!;
      const { title, description, dueDate, dueTime, reminderOffsets } =
        req.body ?? {};

      const cleanTitle =
        typeof title === 'string' ? title.trim().slice(0, 140) : '';
      if (!cleanTitle) {
        res.status(400).json({ error: 'Work Title is required.' });
        return;
      }
      if (!isValidDateStr(dueDate) || !isValidTimeStr(dueTime)) {
        res
          .status(400)
          .json({ error: 'Valid Due Date and Due Time are required.' });
        return;
      }

      const dueAt = kolkataDateTimeToUtc(dueDate, dueTime);
      const offsets: number[] = Array.isArray(reminderOffsets)
        ? Array.from(
            new Set(
              reminderOffsets
                .map((n) => Number(n))
                .filter((n) =>
                  (VALID_REMINDER_OFFSETS as readonly number[]).includes(n)
                )
            )
          )
        : [0];

      const [created] = await db
        .insert(workTasks)
        .values({
          userId: profile.id,
          title: cleanTitle,
          description:
            typeof description === 'string'
              ? description.trim().slice(0, 1000)
              : '',
          dueDate,
          dueTime,
          dueAt,
          reminderOffsets: offsets,
          status: 'pending',
        })
        .returning();

      await syncWorkTaskReminders({ userId: profile.id, task: created });

      const taskReminders = await listWorkReminders(profile.id, created.id);

      res.status(201).json({ task: created, notifications: taskReminders });
    } catch (error) {
      console.error('Error creating work task:', error);
      res.status(500).json({ error: 'Unable to create work task.' });
    }
  });

  // Update work task (title, description, dueDate, dueTime, reminderOffsets, status)
  app.patch(
    '/api/work/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const taskId = sanitizeUuid(req.params.id);
        if (!taskId) {
          res.status(400).json({ error: 'Invalid work task ID.' });
          return;
        }
        const profile = req.profile!;
        const [existing] = await db
          .select()
          .from(workTasks)
          .where(and(eq(workTasks.id, taskId), eq(workTasks.userId, profile.id)))
          .limit(1);

        if (!existing) {
          res.status(404).json({ error: 'Work task not found.' });
          return;
        }

        const body = req.body ?? {};
        const nextTitle =
          typeof body.title === 'string' && body.title.trim()
            ? body.title.trim().slice(0, 140)
            : existing.title;
        const nextDesc =
          typeof body.description === 'string'
            ? body.description.trim().slice(0, 1000)
            : existing.description;
        const nextDate =
          body.dueDate !== undefined ? body.dueDate : existing.dueDate;
        const nextTime =
          body.dueTime !== undefined ? body.dueTime : existing.dueTime;

        if (!isValidDateStr(nextDate) || !isValidTimeStr(nextTime)) {
          res
            .status(400)
            .json({ error: 'Valid Due Date and Due Time are required.' });
          return;
        }

        const nextDueAt = kolkataDateTimeToUtc(nextDate, nextTime);
        const nextOffsets: number[] = Array.isArray(body.reminderOffsets)
          ? Array.from(
              new Set(
                body.reminderOffsets
                  .map((n: unknown) => Number(n))
                  .filter((n: number) =>
                    (VALID_REMINDER_OFFSETS as readonly number[]).includes(n)
                  )
              )
            )
          : existing.reminderOffsets;

        const nextStatus =
          typeof body.status === 'string' &&
          ['pending', 'completed'].includes(body.status)
            ? body.status
            : existing.status;

        const [updated] = await db
          .update(workTasks)
          .set({
            title: nextTitle,
            description: nextDesc,
            dueDate: nextDate,
            dueTime: nextTime,
            dueAt: nextDueAt,
            reminderOffsets: nextOffsets,
            status: nextStatus,
            completedAt:
              nextStatus === 'completed'
                ? existing.completedAt || new Date()
                : null,
            updatedAt: new Date(),
          })
          .where(and(eq(workTasks.id, taskId), eq(workTasks.userId, profile.id)))
          .returning();

        await syncWorkTaskReminders({ userId: profile.id, task: updated });

        const taskReminders = await listWorkReminders(profile.id, updated.id);

        res.json({ task: updated, notifications: taskReminders });
      } catch (error) {
        console.error('Error updating work task:', error);
        res.status(500).json({ error: 'Unable to update work task.' });
      }
    }
  );

  // Delete work task & cancel pending notifications
  app.delete(
    '/api/work/:id',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const taskId = sanitizeUuid(req.params.id);
        if (!taskId) {
          res.status(400).json({ error: 'Invalid work task ID.' });
          return;
        }
        const profile = req.profile!;
        const [deleted] = await db
          .delete(workTasks)
          .where(and(eq(workTasks.id, taskId), eq(workTasks.userId, profile.id)))
          .returning();

        if (!deleted) {
          res.status(404).json({ error: 'Work task not found.' });
          return;
        }

        await cancelWorkTaskReminders(profile.id, taskId);
        res.json({ deleted: true });
      } catch (error) {
        console.error('Error deleting work task:', error);
        res.status(500).json({ error: 'Unable to delete work task.' });
      }
    }
  );

  // Never allow unmatched /api/* endpoints to fall through to SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Mount Vite middleware in development, static dist in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const hmrEnabled = process.env.DISABLE_HMR !== 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrEnabled,
        ws: hmrEnabled ? undefined : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Global JSON error handler so malformed JSON/Express errors never leak HTML <!doctype>
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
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
    if (req.path.startsWith('/api')) {
      res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
      return;
    }
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
  });

  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 10 * 60 * 1000;
  httpServer.headersTimeout = 65 * 1000;
  httpServer.keepAliveTimeout = 65 * 1000;
  attachLiveDictationWebSocket(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Scripto server listening on http://0.0.0.0:${PORT}`);
    startNotificationScheduler();
  });
}

createAppServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
