import { NextFunction, Request, Response } from 'express';
import {
  VerifiedSupabaseUser,
  verifySupabaseAccessToken,
} from '../lib/supabase-admin.ts';
import { getOrCreateProfile } from '../db/users.ts';

export interface ProfileRecord {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  preferredLanguage: string;
  themePreference: string;
}

export interface AuthRequest extends Request {
  user?: VerifiedSupabaseUser;
  profile?: ProfileRecord;
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  let verifiedUser: VerifiedSupabaseUser;
  try {
    verifiedUser = await verifySupabaseAccessToken(token);
  } catch (error) {
    console.error('Error verifying Supabase access token:', error);
    res.status(401).json({ error: 'Invalid or expired authentication session.' });
    return;
  }

  try {
    req.user = verifiedUser;
    const profile = await getOrCreateProfile(
      verifiedUser.uid,
      verifiedUser.email,
      verifiedUser.displayName,
      verifiedUser.photoUrl,
      { emailVerified: verifiedUser.emailVerified }
    );
    req.profile = profile;
    next();
  } catch (error) {
    console.error('Database error loading authenticated user profile:', error);
    const message =
      error instanceof Error &&
      error.message.includes('PostgreSQL database is not configured')
        ? error.message
        : 'Unable to load user profile from database.';
    res.status(500).json({ error: message });
  }
};
