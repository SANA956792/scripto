import type { IncomingMessage, ServerResponse } from 'node:http';

function isValidHttpUrl(candidate: string): boolean {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export default function handler(
  req: IncomingMessage,
  res: ServerResponse
): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method && req.method !== 'GET') {
    res.statusCode = 405;
    res.end(
      JSON.stringify({
        configured: false,
        error: 'Method not allowed. Use GET /api/auth/config.',
      })
    );
    return;
  }

  try {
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

    if (!urlValid || !anonKey) {
      console.error(
        '[vercel/api/auth/config] Missing or invalid Supabase environment variables:',
        missing.join(', ')
      );
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          configured: false,
          error: `Supabase Auth environment variables are missing or invalid: ${missing.join(', ')}.`,
          missing,
        })
      );
      return;
    }

    if (!serviceRoleKey) {
      console.warn(
        '[vercel/api/auth/config] SUPABASE_SERVICE_ROLE_KEY is not set; server verification will fall back to SUPABASE_ANON_KEY.'
      );
    }

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        configured: true,
        url,
        anonKey,
        serviceRoleConfigured: Boolean(serviceRoleKey),
      })
    );
  } catch (err) {
    console.error('[vercel/api/auth/config] Unexpected error:', err);
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        configured: false,
        error: 'Failed to read Supabase Auth configuration from server environment.',
      })
    );
  }
}
