import { createClient, SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null = null;
let cachedConfig: { url: string; anonKey: string } | null = null;
let initPromise: Promise<{
  client: SupabaseClient | null;
  configured: boolean;
  configError?: string;
}> | null = null;

function isValidHttpUrl(candidate: string): boolean {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeUrlForLog(input: RequestInfo | URL): string {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsed = new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function readEnvConfig(): { url: string; anonKey: string } {
  const url = (import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (
    import.meta.env.VITE_SUPABASE_ANON_KEY ||
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();
  return { url, anonKey };
}

function createDiagnosticSupabaseFetch(anonKey: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has('apikey') && anonKey) {
      headers.set('apikey', anonKey);
    }

    const safeTarget = sanitizeUrlForLog(input);
    const hasApiKey = headers.has('apikey');
    const hasAuthorization = headers.has('Authorization');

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
  return createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
      storageKey: 'scripto-supabase-auth',
    },
    global: {
      fetch: createDiagnosticSupabaseFetch(anonKey),
    },
  });
}

export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient) {
    return cachedClient;
  }
  const envCfg = readEnvConfig();
  if (isValidHttpUrl(envCfg.url) && envCfg.anonKey) {
    cachedConfig = envCfg;
    cachedClient = buildSupabaseClient(envCfg.url, envCfg.anonKey);
    return cachedClient;
  }
  if (cachedConfig && isValidHttpUrl(cachedConfig.url) && cachedConfig.anonKey) {
    cachedClient = buildSupabaseClient(cachedConfig.url, cachedConfig.anonKey);
    return cachedClient;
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

      const url = typeof data.url === 'string' ? data.url.trim() : '';
      const anonKey =
        typeof data.anonKey === 'string' ? data.anonKey.trim() : '';

      if (!isValidHttpUrl(url) || !anonKey) {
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
