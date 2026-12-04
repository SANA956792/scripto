import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Session, SupabaseClient, User } from '@supabase/supabase-js';
import { getSupabaseClient, initSupabaseClient } from '../lib/supabase';

export interface AuthUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string;
}

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function mapSupabaseUser(sbUser: User | null | undefined): AuthUser | null {
  if (!sbUser) return null;
  const meta = (sbUser.user_metadata || {}) as Record<string, unknown>;
  const displayName =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    (sbUser.email ? sbUser.email.split('@')[0] : 'Creator');
  const photoURL =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    (typeof meta.picture === 'string' && meta.picture.trim()) ||
    '';

  return {
    uid: sbUser.id,
    email: sbUser.email || '',
    displayName,
    photoURL,
  };
}

function readOAuthCallbackErrorFromUrl(): string | null {
  if (typeof window === 'undefined') return null;

  const searchParams = new URLSearchParams(window.location.search);
  const hashRaw = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const hashParams = new URLSearchParams(hashRaw);

  const errCode = searchParams.get('error') || hashParams.get('error');
  const errDesc =
    searchParams.get('error_description') || hashParams.get('error_description');

  if (!errCode && !errDesc) return null;

  // Clean error params from URL so refreshing does not replay stale OAuth errors
  searchParams.delete('error');
  searchParams.delete('error_code');
  searchParams.delete('error_description');
  const cleanSearch = searchParams.toString();
  const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}`;
  window.history.replaceState({}, document.title, cleanUrl);

  return errDesc || errCode || 'Google sign-in could not be completed.';
}

function cleanOAuthParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  const searchParams = new URLSearchParams(window.location.search);
  let changed = false;

  if (searchParams.has('code')) {
    searchParams.delete('code');
    changed = true;
  }
  if (searchParams.has('state')) {
    searchParams.delete('state');
    changed = true;
  }

  let nextHash = window.location.hash;
  if (
    nextHash &&
    (nextHash.includes('access_token=') ||
      nextHash.includes('refresh_token=') ||
      nextHash.includes('provider_token='))
  ) {
    nextHash = '';
    changed = true;
  }

  if (changed) {
    const cleanSearch = searchParams.toString();
    const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${nextHash}`;
    window.history.replaceState({}, document.title, cleanUrl);
  }
}

function formatSupabaseAuthError(err: unknown): string {
  if (err instanceof Error && err.message) {
    const msg = err.message;
    if (msg.toLowerCase().includes('provider is not enabled')) {
      return 'Google OAuth is not enabled in your Supabase project yet. Enable Google under Supabase Authentication > Providers.';
    }
    if (msg.toLowerCase().includes('redirect')) {
      return `OAuth redirect URL mismatch: ${msg}`;
    }
    return msg;
  }
  return 'Unable to complete Google Sign-In with Supabase.';
}

async function performFetchWithRetry(
  input: string,
  init: RequestInit
): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        return await fetch(input, init);
      } catch {
        throw new Error(
          'Unable to connect to the Scripto server. Please check your internet connection and try again.'
        );
      }
    }
    throw err;
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let subscription: { unsubscribe: () => void } | null = null;
    let supabaseClient: SupabaseClient | null = null;

    const urlOAuthError = readOAuthCallbackErrorFromUrl();
    if (urlOAuthError) {
      setAuthError(urlOAuthError);
    }

    (async () => {
      const { client, configError } = await initSupabaseClient();
      if (!active) return;

      if (!client) {
        if (configError && !urlOAuthError) {
          setAuthError(configError);
        }
        setUser(null);
        setLoading(false);
        return;
      }

      supabaseClient = client;

      try {
        const { data, error } = await client.auth.getSession();
        if (!active) return;
        if (error) {
          setAuthError(formatSupabaseAuthError(error));
        }
        const initialSession: Session | null = data?.session ?? null;
        setUser(mapSupabaseUser(initialSession?.user));
        if (initialSession) {
          cleanOAuthParamsFromUrl();
        }
      } catch (err) {
        if (active) {
          setAuthError(formatSupabaseAuthError(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }

      const { data: listenerData } = client.auth.onAuthStateChange(
        (event, session) => {
          if (!active) return;
          setUser(mapSupabaseUser(session?.user));
          setLoading(false);
          if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
            setAuthError(null);
            cleanOAuthParamsFromUrl();
          }
        }
      );
      subscription = listenerData.subscription;
    })();

    // Preserve and refresh Supabase session seamlessly on browser Back/Forward cache restore
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !supabaseClient) return;
      supabaseClient.auth
        .getSession()
        .then(({ data }) => {
          if (!active) return;
          if (data?.session) {
            setUser(mapSupabaseUser(data.session.user));
          }
          setLoading(false);
        })
        .catch(() => undefined);
    };

    window.addEventListener('pageshow', handlePageShow);

    return () => {
      active = false;
      window.removeEventListener('pageshow', handlePageShow);
      subscription?.unsubscribe();
    };
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    let client = getSupabaseClient();
    if (!client) {
      const initResult = await initSupabaseClient();
      client = initResult.client;
      if (!client) {
        setAuthError(
          initResult.configError ||
            'Supabase Auth is not configured. Add SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in Settings > Secrets.'
        );
        return;
      }
    }

    try {
      const redirectTo = `${window.location.origin}/`;
      const { data, error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          queryParams: {
            access_type: 'offline',
            prompt: 'select_account',
          },
        },
      });
      if (error) {
        throw error;
      }
      if (data?.url && typeof window !== 'undefined') {
        const authUrl = new URL(data.url);
        if (authUrl.pathname !== '/auth/v1/authorize') {
          authUrl.pathname = '/auth/v1/authorize';
        }
        window.location.assign(authUrl.toString());
      }
    } catch (err: unknown) {
      setAuthError(formatSupabaseAuthError(err));
    }
  }, []);

  const logout = useCallback(async () => {
    setAuthError(null);
    const client = getSupabaseClient();
    if (client) {
      const { error } = await client.auth.signOut();
      if (error) {
        setAuthError(formatSupabaseAuthError(error));
      }
    }
    setUser(null);
  }, []);

  const getAccessToken = useCallback(
    async (forceRefresh = false): Promise<string> => {
      let client = getSupabaseClient();
      if (!client) {
        const initResult = await initSupabaseClient();
        client = initResult.client;
      }
      if (!client) {
        throw new Error(
          'Supabase Auth is not configured. Add SUPABASE_URL and SUPABASE_ANON_KEY in Settings > Secrets.'
        );
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(
          'You are currently offline. Connect to the internet to sync your scripts.'
        );
      }

      if (forceRefresh) {
        const { data, error } = await client.auth.refreshSession();
        if (error || !data.session?.access_token) {
          throw new Error(
            'Your sign-in session expired. Please sign in again to continue.'
          );
        }
        return data.session.access_token;
      }

      const { data, error } = await client.auth.getSession();
      if (error) {
        throw new Error(
          'Unable to verify your sign-in session. Check your connection or sign in again.'
        );
      }

      let session = data.session;
      if (!session) {
        throw new Error('Authentication required. Please sign in to continue.');
      }

      const expiresAtMs = (session.expires_at ?? 0) * 1000;
      if (expiresAtMs > 0 && expiresAtMs - Date.now() < 30_000) {
        const refreshed = await client.auth.refreshSession();
        if (refreshed.data.session?.access_token) {
          session = refreshed.data.session;
        }
      }

      return session.access_token;
    },
    []
  );

  const apiFetch = useCallback(
    async (input: string, init: RequestInit = {}) => {
      const token = await getAccessToken(false);

      const buildInit = (bearerToken: string): RequestInit => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${bearerToken}`);
        return {
          ...init,
          headers,
        };
      };

      let response = await performFetchWithRetry(input, buildInit(token));

      if (response.status === 401) {
        const freshToken = await getAccessToken(true);
        response = await performFetchWithRetry(input, buildInit(freshToken));
      }

      return response;
    },
    [getAccessToken]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        authError,
        signInWithGoogle,
        logout,
        getAccessToken,
        apiFetch,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider.');
  }
  return ctx;
}
