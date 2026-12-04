import { createClient, SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null = null;
let cachedConfig: { url: string; anonKey: string } | null = null;
let initPromise: Promise<{
  client: SupabaseClient | null;
  configured: boolean;
  configError?: string;
}> | null = null;

function cleanEnvValue(candidate: unknown): string {
  if (typeof candidate !== 'string') return '';
  return candidate.trim().replace(/^['"]|['"]$/g, '').trim();
}

function normalizeSupabaseBaseUrl(candidate: unknown): string {
  const cleaned = cleanEnvValue(candidate);
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.pathname && parsed.pathname !== '/') {
      console.warn(
        `[supabase-client] Stripped unexpected path "${parsed.pathname}" from Supabase URL; using base origin "${parsed.origin}".`
      );
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function isUsablePublicKey(candidate: string): boolean {
  if (!candidate) return false;
  const lower = candidate.toLowerCase();
  if (lower === 'undefined' || lower === 'null' || candidate.startsWith('MY_')) {
    return false;
  }
  if (candidate.startsWith('sb_secret_')) {
    return false;
  }
  return true;
}

function sanitizeUrlForLog(input: RequestInfo | URL): string {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsed = new URL(
      raw,
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    );
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function isSupabaseTarget(input: RequestInfo | URL, supabaseUrl: string): boolean {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const targetOrigin = new URL(
      raw,
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    ).origin;
    const expectedOrigin = new URL(supabaseUrl).origin;
    return targetOrigin === expectedOrigin;
  } catch {
    return false;
  }
}

function readEnvConfig(): { url: string; anonKey: string } {
  const url = normalizeSupabaseBaseUrl(import.meta.env.VITE_SUPABASE_URL);
  const anonKey = cleanEnvValue(
    import.meta.env.VITE_SUPABASE_ANON_KEY ||
      import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      ''
  );
  return { url, anonKey };
}

function createDiagnosticSupabaseFetch(
  supabaseUrl: string,
  anonKey: string
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(
      input instanceof Request ? input.headers : undefined
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }

    if (isSupabaseTarget(input, supabaseUrl)) {
      const existingApiKey = (headers.get('apikey') || '').trim();
      if (
        !existingApiKey ||
        existingApiKey === 'undefined' ||
        existingApiKey === 'null'
      ) {
        headers.set('apikey', anonKey);
      }
    }

    const safeTarget = sanitizeUrlForLog(input);
    const hasApiKey = Boolean((headers.get('apikey') || '').trim());
    const hasAuthorization = Boolean((headers.get('Authorization') || '').trim());

    const response = await fetch(input, {
      ...init,
      headers,
    });

    if (!response.ok) {
      console.error('[supabase-client] Request failed', {
        url: safeTarget,
        status: response.status,
        hasApiKey,
        hasAuthorization,
      });
    }

    return response;
  };
}

function buildSupabaseClient(url: string, anonKey: string): SupabaseClient {
  const baseOrigin = normalizeSupabaseBaseUrl(url);
  if (!baseOrigin) {
    throw new Error('Invalid Supabase base URL.');
  }
  return createClient(baseOrigin, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
      storageKey: 'scripto-supabase-auth',
    },
    global: {
      fetch: createDiagnosticSupabaseFetch(baseOrigin, anonKey),
    },
  });
}

export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient) {
    return cachedClient;
  }
  const envCfg = readEnvConfig();
  if (envCfg.url && isUsablePublicKey(envCfg.anonKey)) {
    cachedConfig = envCfg;
    cachedClient = buildSupabaseClient(envCfg.url, envCfg.anonKey);
    return cachedClient;
  }
  if (cachedConfig) {
    const normalizedCachedUrl = normalizeSupabaseBaseUrl(cachedConfig.url);
    if (normalizedCachedUrl && isUsablePublicKey(cachedConfig.anonKey)) {
      cachedClient = buildSupabaseClient(normalizedCachedUrl, cachedConfig.anonKey);
      return cachedClient;
    }
  }
  return null;
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseClient() !== null;
}

interface ConfigApiResponse {
  configured?: boolean;
  url?: string;
  anonKey?: string;
  error?: string;
  missing?: string[];
}

export async function initSupabaseClient(): Promise<{
  client: SupabaseClient | null;
  configured: boolean;
  configError?: string;
}> {
  const existing = getSupabaseClient();
  if (existing) {
    return { client: existing, configured: true };
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const res = await fetch('/api/auth/config', {
        method: 'GET',
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
        },
      });

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const rawText = await res.text();
      const trimmed = rawText.trim();

      const looksLikeHtml =
        contentType.includes('text/html') ||
        trimmed.startsWith('<!doctype') ||
        trimmed.startsWith('<html') ||
        trimmed.startsWith('<');

      if (looksLikeHtml) {
        return {
          client: null,
          configured: false,
          configError: `Configuration endpoint (/api/auth/config) returned an HTML page instead of JSON (HTTP ${res.status}). Verify the /api/auth/config route is deployed and not rewritten to index.html.`,
        };
      }

      let data: ConfigApiResponse = {};
      if (trimmed) {
        try {
          data = JSON.parse(trimmed) as ConfigApiResponse;
        } catch {
          return {
            client: null,
            configured: false,
            configError: `Configuration endpoint (/api/auth/config) returned invalid JSON (HTTP ${res.status}).`,
          };
        }
      }

      if (!res.ok) {
        if (res.status === 404) {
          return {
            client: null,
            configured: false,
            configError:
              data.error ||
              'Supabase Auth configuration endpoint (/api/auth/config) returned 404 Not Found. Verify the backend route or Vercel API function is deployed.',
          };
        }
        if (res.status === 401 || res.status === 403) {
          return {
            client: null,
            configured: false,
            configError:
              data.error ||
              `Access denied (HTTP ${res.status}) when reading /api/auth/config. Ensure /api/auth/config is publicly accessible without authentication protection.`,
          };
        }
        return {
          client: null,
          configured: false,
          configError:
            data.error ||
            `Server error (HTTP ${res.status}) while loading Supabase Auth configuration.`,
        };
      }

      const url = normalizeSupabaseBaseUrl(data.url);
      const anonKey = cleanEnvValue(data.anonKey);

      if (!url || !isUsablePublicKey(anonKey)) {
        return {
          client: null,
          configured: false,
          configError:
            data.error ||
            'Supabase Auth is not configured on the server. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in your environment variables.',
        };
      }

      cachedConfig = { url, anonKey };
      if (!cachedClient) {
        cachedClient = buildSupabaseClient(url, anonKey);
      }
      return { client: cachedClient, configured: true };
    } catch {
      return {
        client: null,
        configured: false,
        configError:
          'Unable to reach /api/auth/config on the Scripto server. Check your network connection and server deployment.',
      };
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}
