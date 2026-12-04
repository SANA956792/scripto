import { createClient, SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null = null;
let cachedConfig: { url: string; anonKey: string } | null = null;
let initPromise: Promise<{
  client: SupabaseClient | null;
  configured: boolean;
  configError?: string;
}> | null = null;

function readEnvConfig(): { url: string; anonKey: string } {
  const url = (import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (
    import.meta.env.VITE_SUPABASE_ANON_KEY ||
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();
  return { url, anonKey };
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
  });
}

export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient) {
    return cachedClient;
  }
  const envCfg = readEnvConfig();
  if (envCfg.url && envCfg.anonKey) {
    cachedConfig = envCfg;
    cachedClient = buildSupabaseClient(envCfg.url, envCfg.anonKey);
    return cachedClient;
  }
  if (cachedConfig?.url && cachedConfig?.anonKey) {
    cachedClient = buildSupabaseClient(cachedConfig.url, cachedConfig.anonKey);
    return cachedClient;
  }
  return null;
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseClient() !== null;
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
      const res = await fetch('/api/auth/config', { cache: 'no-store' });
      if (!res.ok) {
        return {
          client: null,
          configured: false,
          configError:
            'Unable to load Supabase Auth configuration from the Scripto server.',
        };
      }
      const data = (await res.json()) as {
        configured?: boolean;
        url?: string;
        anonKey?: string;
      };
      const url = typeof data.url === 'string' ? data.url.trim() : '';
      const anonKey =
        typeof data.anonKey === 'string' ? data.anonKey.trim() : '';
      if (!url || !anonKey) {
        return {
          client: null,
          configured: false,
          configError:
            'Supabase Auth is not configured yet. Please add SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in Settings > Secrets.',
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
          'Unable to load Supabase Auth configuration. Please check your connection and try again.',
      };
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}
