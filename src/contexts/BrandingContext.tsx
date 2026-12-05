import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  clearCustomBrandingLocal,
  getCustomBrandingLocal,
  saveCustomBrandingLocal,
} from '../lib/scriptoDb';
import { parseJsonResponse } from '../utils/httpResponse';

export interface BrandingState {
  logoUrl: string;
  isCustom: boolean;
  mimeType: string;
  originalFilename: string;
  width: number | null;
  height: number | null;
  updatedAt: string;
}

const DEFAULT_BRANDING: BrandingState = {
  logoUrl: '/assets/aistudio/Orange_Quill_App_Icon_6a2703c2.png',
  isCustom: false,
  mimeType: 'image/png',
  originalFilename: 'Orange Quill App Icon.png',
  width: 1254,
  height: 1254,
  updatedAt: 'default',
};

const BRANDING_CACHE_KEY = 'voicescript_branding_v1';

const ALLOWED_LOGO_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.svg', '.webp'];
const ALLOWED_LOGO_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/svg+xml',
  'image/webp',
]);
const MAX_LOGO_SIZE_BYTES = 10 * 1024 * 1024;

interface BrandingContextValue {
  branding: BrandingState;
  isLoading: boolean;
  isUploading: boolean;
  refreshBranding: () => Promise<void>;
  uploadLogo: (file: File) => Promise<BrandingState>;
  resetLogo: () => Promise<BrandingState>;
  handleLogoLoadError: () => void;
}

const BrandingContext = createContext<BrandingContextValue | null>(null);

function isSafeLogoUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  if (url.startsWith('/')) return true;
  return /^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,[a-zA-Z0-9+/=]+$/i.test(
    url.trim()
  );
}

function readCachedBranding(): BrandingState {
  try {
    const raw = localStorage.getItem(BRANDING_CACHE_KEY);
    if (!raw) return DEFAULT_BRANDING;
    const parsed = JSON.parse(raw) as Partial<BrandingState>;
    if (isSafeLogoUrl(parsed.logoUrl) && typeof parsed.mimeType === 'string') {
      return {
        logoUrl: parsed.logoUrl,
        isCustom: Boolean(parsed.isCustom),
        mimeType: parsed.mimeType,
        originalFilename:
          typeof parsed.originalFilename === 'string'
            ? parsed.originalFilename
            : 'Studio Logo',
        width: typeof parsed.width === 'number' ? parsed.width : null,
        height: typeof parsed.height === 'number' ? parsed.height : null,
        updatedAt:
          typeof parsed.updatedAt === 'string' ? parsed.updatedAt : 'default',
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_BRANDING;
}

function writeCachedBranding(state: BrandingState): void {
  try {
    localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors for large custom logos (IndexedDB still holds full data URL)
  }
}

function resolveMimeTypeForFile(file: File): string {
  const mime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_LOGO_MIMES.has(mime)) return mime;
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

function readExactFileAsDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
        resolve(reader.result);
      } else {
        reject(new Error('Unable to read the selected logo image file.'));
      }
    };
    reader.onerror = () => {
      reject(new Error('Unable to read the selected logo image file.'));
    };
    reader.readAsDataURL(file);
  });
}

function probeImageDimensions(
  dataUrl: string
): Promise<{ width: number | null; height: number | null }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth > 0 ? img.naturalWidth : null,
        height: img.naturalHeight > 0 ? img.naturalHeight : null,
      });
    };
    img.onerror = () => {
      resolve({ width: null, height: null });
    };
    img.src = dataUrl;
  });
}

function upsertHeadLink(
  rel: string,
  href: string,
  extraAttrs?: Record<string, string>
): void {
  let link = document.head.querySelector<HTMLLinkElement>(
    `link[rel="${rel}"]`
  );
  if (!link) {
    link = document.createElement('link');
    link.rel = rel;
    document.head.appendChild(link);
  }
  link.href = href;
  if (extraAttrs) {
    Object.entries(extraAttrs).forEach(([k, v]) => {
      if (v) {
        link!.setAttribute(k, v);
      } else {
        link!.removeAttribute(k);
      }
    });
  }
}

function syncDocumentBranding(state: BrandingState): void {
  if (typeof document === 'undefined') return;
  const safeHref = isSafeLogoUrl(state.logoUrl)
    ? state.logoUrl
    : DEFAULT_BRANDING.logoUrl;

  upsertHeadLink('icon', safeHref, { type: state.mimeType });
  upsertHeadLink('shortcut icon', safeHref, { type: state.mimeType });
  upsertHeadLink('apple-touch-icon', safeHref);

  const versionParam = encodeURIComponent(state.updatedAt || 'default');
  upsertHeadLink(
    'manifest',
    `/api/branding/manifest.webmanifest?app=scripto&v=${versionParam}`
  );

  let ogImage = document.head.querySelector<HTMLMetaElement>(
    'meta[property="og:image"]'
  );
  if (!ogImage) {
    ogImage = document.createElement('meta');
    ogImage.setAttribute('property', 'og:image');
    document.head.appendChild(ogImage);
  }
  ogImage.content = safeHref.startsWith('data:')
    ? DEFAULT_BRANDING.logoUrl
    : safeHref;
}

export const BrandingProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [branding, setBranding] = useState<BrandingState>(readCachedBranding);
  const [isLoading, setIsLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const brandingRef = useRef<BrandingState>(branding);

  useEffect(() => {
    brandingRef.current = branding;
  }, [branding]);

  const applyBrandingState = useCallback((next: BrandingState) => {
    brandingRef.current = next;
    setBranding(next);
    writeCachedBranding(next);
    syncDocumentBranding(next);
  }, []);

  const refreshBranding = useCallback(async () => {
    try {
      // 1. Check local browser IndexedDB first so custom uploaded logos survive serverless cold starts
      const localCustom = await getCustomBrandingLocal();
      if (localCustom && localCustom.isCustom && isSafeLogoUrl(localCustom.logoUrl)) {
        applyBrandingState(localCustom);
        setIsLoading(false);
        return;
      }

      // 2. Otherwise query server branding endpoint
      const res = await fetch('/api/branding', { cache: 'no-store' });
      const data = await parseJsonResponse<BrandingState>(
        res,
        'Unable to load studio branding.'
      );
      if (data && isSafeLogoUrl(data.logoUrl)) {
        // Never downgrade an active local custom data: logo back to server default
        if (
          !data.isCustom &&
          brandingRef.current.isCustom &&
          brandingRef.current.logoUrl.startsWith('data:')
        ) {
          return;
        }
        applyBrandingState({
          logoUrl: data.logoUrl,
          isCustom: Boolean(data.isCustom),
          mimeType: data.mimeType || 'image/png',
          originalFilename: data.originalFilename || 'Studio Logo',
          width: typeof data.width === 'number' ? data.width : null,
          height: typeof data.height === 'number' ? data.height : null,
          updatedAt: data.updatedAt || 'default',
        });
      }
    } catch (err) {
      console.error('Branding fetch error:', err);
    } finally {
      setIsLoading(false);
    }
  }, [applyBrandingState]);

  useEffect(() => {
    syncDocumentBranding(branding);
  }, [branding]);

  useEffect(() => {
    refreshBranding();
  }, [refreshBranding]);

  const uploadLogo = useCallback(
    async (file: File): Promise<BrandingState> => {
      const lowerName = (file.name || '').toLowerCase();
      const hasValidExt = ALLOWED_LOGO_EXTENSIONS.some((ext) =>
        lowerName.endsWith(ext)
      );
      const mime = (file.type || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_LOGO_MIMES.has(mime) && !hasValidExt) {
        throw new Error(
          'Unsupported file type. Please upload a PNG, JPG, SVG, or WEBP logo.'
        );
      }
      if (file.size === 0) {
        throw new Error('The selected image file is empty.');
      }
      if (file.size > MAX_LOGO_SIZE_BYTES) {
        throw new Error('Logo image must be 10 MB or smaller.');
      }

      setIsUploading(true);
      try {
        // Read exact unmodified bytes as a lossless data: URL and persist locally in IndexedDB
        const dataUrl = await readExactFileAsDataUrl(file);
        const resolvedMime = resolveMimeTypeForFile(file);
        const dims = await probeImageDimensions(dataUrl);
        const nowIso = new Date().toISOString();

        const exactLocalState: BrandingState = {
          logoUrl: dataUrl,
          isCustom: true,
          mimeType: resolvedMime,
          originalFilename: file.name || 'custom-logo',
          width: dims.width,
          height: dims.height,
          updatedAt: nowIso,
        };

        await saveCustomBrandingLocal(exactLocalState);
        applyBrandingState(exactLocalState);

        // Best-effort sync to server so manifest/SSR metadata also stays aware when writable
        try {
          const formData = new FormData();
          formData.append('logo', file);
          const res = await fetch('/api/branding/logo', {
            method: 'POST',
            body: formData,
          });
          if (!res.ok) {
            console.warn('Server logo upload returned HTTP', res.status);
          }
        } catch {
          // Non-fatal: exact uploaded logo is already persisted locally
        }

        return exactLocalState;
      } finally {
        setIsUploading(false);
      }
    },
    [applyBrandingState]
  );

  const resetLogo = useCallback(async (): Promise<BrandingState> => {
    setIsUploading(true);
    try {
      await clearCustomBrandingLocal().catch(() => undefined);
      let restored = DEFAULT_BRANDING;
      try {
        const res = await fetch('/api/branding/logo', {
          method: 'DELETE',
        });
        if (res.ok) {
          const data = await parseJsonResponse<BrandingState>(
            res,
            'Unable to restore default logo.'
          );
          if (data && isSafeLogoUrl(data.logoUrl)) {
            restored = data;
          }
        }
      } catch {
        // Fall back to DEFAULT_BRANDING
      }
      applyBrandingState(restored);
      return restored;
    } finally {
      setIsUploading(false);
    }
  }, [applyBrandingState]);

  const handleLogoLoadError = useCallback(() => {
    if (brandingRef.current.logoUrl === DEFAULT_BRANDING.logoUrl) return;
    void clearCustomBrandingLocal().catch(() => undefined);
    applyBrandingState(DEFAULT_BRANDING);
  }, [applyBrandingState]);

  return (
    <BrandingContext.Provider
      value={{
        branding,
        isLoading,
        isUploading,
        refreshBranding,
        uploadLogo,
        resetLogo,
        handleLogoLoadError,
      }}
    >
      {children}
    </BrandingContext.Provider>
  );
};

export function useBranding(): BrandingContextValue {
  const ctx = useContext(BrandingContext);
  if (!ctx) {
    throw new Error('useBranding must be used within BrandingProvider.');
  }
  return ctx;
}
