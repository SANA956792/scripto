import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  browserLocalPersistence,
  getRedirectResult,
  indexedDBLocalPersistence,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  User,
} from 'firebase/auth';
import { auth, googleAuthProvider } from '../lib/firebase';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function formatAuthErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code;
  if (code === 'auth/popup-blocked') {
    return 'Sign-in popup was blocked by your browser. Allow popups for this site and try again.';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'Sign-in window was closed before completing login. Please try again.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error while signing in. Please check your internet connection and try again.';
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Unable to complete Google Sign-In.';
}

async function performFetchWithRetry(
  input: string,
  init: RequestInit
): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err: unknown) {
    // Retry once after brief delay for transient connection resets
    if (err instanceof TypeError) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        return await fetch(input, init);
      } catch {
        throw new Error(
          'Unable to connect to the VoiceScript Studio server. Please check your internet connection and try again.'
        );
      }
    }
    throw err;
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => auth.currentUser);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let unsub: (() => void) | undefined;

    (async () => {
      try {
        await setPersistence(auth, indexedDBLocalPersistence).catch(() =>
          setPersistence(auth, browserLocalPersistence)
        );
      } catch {
        // Ignore fallback persistence errors
      }

      // Complete redirect sign-in if returning from mobile redirect auth
      try {
        await getRedirectResult(auth);
      } catch (err) {
        if (active) {
          setAuthError(formatAuthErrorMessage(err));
        }
      }

      // Wait until Firebase Auth finishes restoring persisted session from IndexedDB/localStorage
      try {
        await auth.authStateReady();
      } catch {
        // Ignore and let listener resolve
      }

      if (!active) return;

      setUser(auth.currentUser);
      setLoading(false);

      unsub = onAuthStateChanged(auth, (firebaseUser) => {
        if (!active) return;
        setUser(firebaseUser);
        setLoading(false);
      });
    })();

    // Preserve and refresh session seamlessly on browser Back/Forward cache restore
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && auth.currentUser) {
        setUser(auth.currentUser);
        setLoading(false);
        auth.currentUser.getIdToken(false).catch(() => undefined);
      }
    };

    window.addEventListener('pageshow', handlePageShow);

    return () => {
      active = false;
      window.removeEventListener('pageshow', handlePageShow);
      if (unsub) unsub();
    };
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      await setPersistence(auth, indexedDBLocalPersistence).catch(() =>
        setPersistence(auth, browserLocalPersistence)
      );
      await signInWithPopup(auth, googleAuthProvider);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'auth/popup-blocked') {
        try {
          await signInWithRedirect(auth, googleAuthProvider);
          return;
        } catch (redirectErr) {
          setAuthError(formatAuthErrorMessage(redirectErr));
          return;
        }
      }
      setAuthError(formatAuthErrorMessage(err));
    }
  }, []);

  const logout = useCallback(async () => {
    setAuthError(null);
    await signOut(auth);
  }, []);

  const apiFetch = useCallback(
    async (input: string, init: RequestInit = {}) => {
      await auth.authStateReady().catch(() => undefined);
      const currentUser = auth.currentUser;
      if (!currentUser) {
        throw new Error('Authentication required. Please sign in to continue.');
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(
          'You are currently offline. Connect to the internet to sync your scripts.'
        );
      }

      let token: string;
      try {
        token = await currentUser.getIdToken();
      } catch {
        throw new Error(
          'Unable to verify your sign-in session. Check your connection or sign in again.'
        );
      }

      const buildInit = (bearerToken: string): RequestInit => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${bearerToken}`);
        return {
          ...init,
          headers,
        };
      };

      let response = await performFetchWithRetry(input, buildInit(token));

      // If token expired or was rejected, force-refresh Firebase ID token once and retry
      if (response.status === 401) {
        try {
          const freshToken = await currentUser.getIdToken(true);
          response = await performFetchWithRetry(input, buildInit(freshToken));
        } catch {
          throw new Error(
            'Your sign-in session expired. Please sign in again to continue.'
          );
        }
      }

      return response;
    },
    []
  );

  return (
    <AuthContext.Provider
      value={{ user, loading, authError, signInWithGoogle, logout, apiFetch }}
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
