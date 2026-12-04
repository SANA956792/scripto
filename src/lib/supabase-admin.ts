import { createClient, SupabaseClient } from '@supabase/supabase-js';

export interface VerifiedSupabaseUser {
  uid: string;
  email: string;
  displayName?: string;
  photoUrl?: string;
  emailVerified: boolean;
}

export interface SupabaseEnvStatus {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
  configured: boolean;
  serviceRoleConfigured: boolean;
  missing: string[];
  error?: string;
}

let cachedServerClient: SupabaseClient | null = null;
let cachedSignature = '';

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
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function createServerDiagnosticFetch(apiKey: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has('apikey') && apiKey) {
      headers.set('apikey', apiKey);
    }

    const safeTarget = sanitizeUrlForLog(input);
    const hasApiKey = headers.has('apikey');
    const hasAuthorization = headers.has('Authorization');

    const response = await fetch(input, {
      ...init,
      headers,
    });

    if (!response.ok) {
      console.error('[supabase-admin] Request failed', {
        url: safeTarget,
        status: response.status,
        hasApiKey,
        hasAuthorization,
      });
    }

    return response;
  };
}

export function getSupabaseEnvStatus(): SupabaseEnvStatus {
  const url = (
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  ).trim();

  const anonKey = (
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();

  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  const missing: string[] = [];
  const urlValid = isValidHttpUrl(url);

  if (!url) {
    missing.push('SUPABASE_URL');
  } else if (!urlValid) {
    missing.push('SUPABASE_URL (invalid URL format)');
  }

  if (!anonKey) {
    missing.push('SUPABASE_ANON_KEY');
  }

  if (!serviceRoleKey) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  }

  const configured = Boolean(urlValid && anonKey);
  let error: string | undefined;

  if (!configured) {
    error = `Supabase Auth server environment variables are missing or invalid: ${missing.join(', ')}.`;
  } else if (!serviceRoleKey) {
    error =
      'SUPABASE_SERVICE_ROLE_KEY is not set on the server. Add it in your environment variables for full server-side verification.';
  }

  return {
    url: urlValid ? url : '',
    anonKey,
    serviceRoleKey,
    configured,
    serviceRoleConfigured: Boolean(serviceRoleKey),
    missing,
    error,
  };
}

export function getPublicSupabaseConfig(): {
  configured: boolean;
  url: string;
  anonKey: string;
  serviceRoleConfigured: boolean;
  missing: string[];
  error?: string;
} {
  const status = getSupabaseEnvStatus();
  // Never expose serviceRoleKey to the client
  return {
    configured: status.configured,
    url: status.url,
    anonKey: status.anonKey,
    serviceRoleConfigured: status.serviceRoleConfigured,
    missing: status.missing,
    ...(status.configured ? {} : { error: status.error }),
  };
}

function getSupabaseServerClient(): SupabaseClient {
  const status = getSupabaseEnvStatus();
  const key = status.serviceRoleKey || status.anonKey;

  if (!status.url || !key) {
    throw new Error(
      status.error ||
        'Supabase Auth is not configured on the server. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY.'
    );
  }

  const signature = `${status.url}::${key}`;
  if (!cachedServerClient || cachedSignature !== signature) {
    cachedServerClient = createClient(status.url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: createServerDiagnosticFetch(key),
      },
    });
    cachedSignature = signature;
  }

  return cachedServerClient;
}

export async function verifySupabaseAccessToken(
  token: string
): Promise<VerifiedSupabaseUser> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new Error('Missing Supabase access token.');
  }

  const client = getSupabaseServerClient();
  const { data, error } = await client.auth.getUser(cleanToken);
  if (error || !data.user) {
    throw new Error(
      error?.message || 'Invalid or expired Supabase session token.'
    );
  }

  const user = data.user;
  const meta = (user.user_metadata || {}) as Record<string, unknown>;
  const displayName =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    undefined;
  const photoUrl =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    (typeof meta.picture === 'string' && meta.picture.trim()) ||
    undefined;

  const emailVerified = Boolean(
    user.email_confirmed_at ||
      user.confirmed_at ||
      meta.email_verified === true ||
      user.app_metadata?.provider === 'google'
  );

  return {
    uid: user.id,
    email: user.email || '',
    displayName,
    photoUrl,
    emailVerified,
  };
}
