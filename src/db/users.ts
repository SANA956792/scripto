import { eq, sql } from 'drizzle-orm';
import { db } from './index.ts';
import { profiles } from './schema.ts';

export async function getOrCreateProfile(
  uid: string,
  email: string,
  displayName?: string,
  photoUrl?: string,
  options?: { emailVerified?: boolean }
) {
  try {
    const existing = await db
      .select()
      .from(profiles)
      .where(eq(profiles.uid, uid))
      .limit(1);

    if (existing.length > 0) {
      const current = existing[0];
      const nextDisplayName = displayName ?? current.displayName;
      const nextPhotoUrl = photoUrl ?? current.photoUrl;
      if (
        current.email !== email ||
        current.displayName !== nextDisplayName ||
        current.photoUrl !== nextPhotoUrl
      ) {
        const updated = await db
          .update(profiles)
          .set({
            email,
            displayName: nextDisplayName,
            photoUrl: nextPhotoUrl,
            updatedAt: new Date(),
          })
          .where(eq(profiles.id, current.id))
          .returning();
        return updated[0];
      }
      return current;
    }

    // Preserve existing user scripts/data when migrating an existing account by verified email
    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail && options?.emailVerified) {
      const existingByEmail = await db
        .select()
        .from(profiles)
        .where(sql`lower(${profiles.email}) = ${normalizedEmail}`)
        .limit(1);

      if (existingByEmail.length > 0) {
        const current = existingByEmail[0];
        const nextDisplayName = displayName ?? current.displayName;
        const nextPhotoUrl = photoUrl ?? current.photoUrl;
        const migrated = await db
          .update(profiles)
          .set({
            uid,
            email,
            displayName: nextDisplayName,
            photoUrl: nextPhotoUrl,
            updatedAt: new Date(),
          })
          .where(eq(profiles.id, current.id))
          .returning();
        return migrated[0];
      }
    }

    const result = await db
      .insert(profiles)
      .values({
        uid,
        email,
        displayName: displayName || email.split('@')[0] || 'Creator',
        photoUrl: photoUrl || '',
      })
      .onConflictDoUpdate({
        target: profiles.uid,
        set: {
          email,
          updatedAt: new Date(),
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database query failed in getOrCreateProfile:', error);
    throw new Error('Failed to load user profile.', { cause: error });
  }
}
