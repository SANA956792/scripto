import type { IncomingMessage, ServerResponse } from 'node:http';
import { getPublicSupabaseConfig } from '../../src/lib/supabase-admin.ts';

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
    const config = getPublicSupabaseConfig();

    if (!config.configured) {
      console.error(
        '[vercel/api/auth/config] Missing or invalid Supabase environment variables:',
        config.missing.join(', ')
      );
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          configured: false,
          error:
            config.error ||
            'Supabase Auth environment variables are missing or invalid.',
          missing: config.missing,
        })
      );
      return;
    }

    if (!config.serviceRoleConfigured) {
      console.warn(
        '[vercel/api/auth/config] SUPABASE_SERVICE_ROLE_KEY is missing or invalid; server verification will fall back to SUPABASE_ANON_KEY.'
      );
    }

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        configured: true,
        url: config.url,
        anonKey: config.anonKey,
        serviceRoleConfigured: config.serviceRoleConfigured,
        missing: config.missing,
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
