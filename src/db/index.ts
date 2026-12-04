import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

function cleanEnvValue(candidate: unknown): string {
  if (typeof candidate !== 'string') return '';
  return candidate.trim().replace(/^['"]|['"]$/g, '').trim();
}

function getConnectionString(): string {
  return cleanEnvValue(
    process.env.DATABASE_URL ||
      process.env.POSTGRES_URL ||
      process.env.POSTGRES_PRISMA_URL ||
      process.env.SUPABASE_DB_URL ||
      ''
  );
}

function shouldUseSsl(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    if (sslMode === 'disable') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      return sslMode === 'require' || sslMode === 'verify-full';
    }
    return true;
  } catch {
    return false;
  }
}

export function isDatabaseConfigured(): boolean {
  return Boolean(cleanEnvValue(process.env.SQL_HOST) || getConnectionString());
}

export const createPool = () => {
  if (!global._postgresPool) {
    const sqlHost = cleanEnvValue(process.env.SQL_HOST);
    const connectionString = getConnectionString();
    const isServerless = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

    if (sqlHost) {
      global._postgresPool = new Pool({
        host: sqlHost,
        user: cleanEnvValue(process.env.SQL_USER),
        password: cleanEnvValue(process.env.SQL_PASSWORD),
        database: cleanEnvValue(process.env.SQL_DB_NAME),
        max: isServerless ? 5 : 10,
        idleTimeoutMillis: isServerless ? 10000 : 30000,
        connectionTimeoutMillis: 15000,
      });
    } else if (connectionString) {
      global._postgresPool = new Pool({
        connectionString,
        ssl: shouldUseSsl(connectionString)
          ? { rejectUnauthorized: false }
          : undefined,
        max: isServerless ? 5 : 10,
        idleTimeoutMillis: isServerless ? 10000 : 30000,
        connectionTimeoutMillis: 15000,
      });
    } else {
      throw new Error(
        'PostgreSQL database is not configured. Set DATABASE_URL (for Vercel / Supabase Postgres) or SQL_HOST (for Cloud SQL).'
      );
    }

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export function getDb() {
  return drizzle(createPool(), { schema });
}

export const db = new Proxy({} as ReturnType<typeof drizzle<typeof schema>>, {
  get(_target, prop, receiver) {
    const instance = getDb();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});
