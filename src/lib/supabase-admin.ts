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

function cleanEnvValue(candidate: unknown): string {
  if (typeof candidate !== 'string') return '';
  return candidate.trim().replace(/^['"]|['"]$/g, '').trim();
}

function normalizeSupabaseBaseUrl(candidate: unknown): {
  origin: string;
  strippedPath: string;
} {
  const cleaned = cleanEnvValue(candidate);
  if (!cleaned) return { origin: '', strippedPath: '' };
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { origin: '', strippedPath: '' };
    }
    const strippedPath =
      parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return { origin: parsed.origin, strippedPath };
  } catch {
    return { origin: '', strippedPath: '' };
  }
}

function isValidKeyString(candidate: string): boolean {
  if (!candidate) return false;
  const lower = candidate.toLowerCase();
  if (lower === 'undefined' || lower === 'null' || candidate.startsWith('MY_')) {
    return false;
  }
  return candidate.length >= 16;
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

function isSupabaseTarget(input: RequestInfo | URL, supabaseUrl: string): boolean {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return new URL(raw).origin === new URL(supabaseUrl).origin;
  } catch {
    return false;
  }
}

function createServerDiagnosticFetch(
  supabaseUrl: string,
  apiKey: string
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
        headers.set('apikey', apiKey);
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
  const rawUrl = cleanEnvValue(
    process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      ''
  );
  const normalizedUrl = normalizeSupabaseBaseUrl(rawUrl);
  if (normalizedUrl.strippedPath) {
    console.warn(
      `[supabase-admin] Stripped unexpected path "${normalizedUrl.strippedPath}" from SUPABASE_URL; using base origin "${normalizedUrl.origin}".`
    );
  }
  const url = normalizedUrl.origin;

  const anonKey = cleanEnvValue(
    process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      ''
  );

  const serviceRoleKey = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY || '');

  const missing: string[] = [];
  const urlValid = Boolean(url);

  if (!rawUrl) {
    missing.push('SUPABASE_URL');
  } else if (!urlValid) {
    missing.push('SUPABASE_URL (invalid URL format)');
  }

  let anonKeyValid = isValidKeyString(anonKey);
  if (!anonKey) {
    missing.push('SUPABASE_ANON_KEY');
  } else if (anonKey.startsWith('sb_secret_')) {
    anonKeyValid = false;
    missing.push('SUPABASE_ANON_KEY (cannot be an sb_secret_ key)');
  } else if (!anonKeyValid) {
    missing.push('SUPABASE_ANON_KEY (invalid key format)');
  }

  const serviceRoleValid = isValidKeyString(serviceRoleKey);
  if (!serviceRoleKey) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  } else if (serviceRoleKey.startsWith('sb_publishable_')) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY (cannot be an sb_publishable_ key)');
  } else if (!serviceRoleValid) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY (invalid key format)');
  }

  const configured = Boolean(urlValid && anonKeyValid);
  let error: string | undefined;

  if (!configured) {
    error = `Supabase Auth server environment variables are missing or invalid: ${missing.join(', ')}.`;
  } else if (!serviceRoleKey || !serviceRoleValid) {
    error =
      'SUPABASE_SERVICE_ROLE_KEY is missing or invalid on the server. Add it in your environment variables for full server-side verification.';
  }

  return {
    url: urlValid ? url : '',
    anonKey: anonKeyValid ? anonKey : '',
    serviceRoleKey: serviceRoleValid ? serviceRoleKey : '',
    configured,
    serviceRoleConfigured: Boolean(serviceRoleValid && !serviceRoleKey.startsWith('sb_publishable_')),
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
        fetch: createServerDiagnosticFetch(status.url, key),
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
