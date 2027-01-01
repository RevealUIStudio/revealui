/**
 * Media database queries
 */

import { and, count, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { Database } from '../client/index.js';
import { media } from '../schema/admin.js';

/** Count media matching filters (for pagination) */
export async function countMedia(
  db: Database,
  options: { mimeType?: string; uploadedBy?: string; uploadedByIds?: readonly string[] } = {},
) {
  const { mimeType, uploadedBy, uploadedByIds } = options;
  const conditions = [
    isNull(media.deletedAt),
    ...(mimeType ? [like(media.mimeType, `${mimeType}%`)] : []),
    ...(uploadedBy ? [eq(media.uploadedBy, uploadedBy)] : []),
    ...(uploadedByIds
      ? [uploadedByIds.length > 0 ? inArray(media.uploadedBy, [...uploadedByIds]) : sql`false`]
      : []),
  ];
  const result = await db
    .select({ total: count() })
    .from(media)
    .where(and(...conditions));
  return result[0]?.total ?? 0;
}

export async function getAllMedia(
  db: Database,
  options: {
    mimeType?: string;
    uploadedBy?: string;
    uploadedByIds?: readonly string[];
    limit?: number;
    offset?: number;
  } = {},
) {
  const { mimeType, uploadedBy, uploadedByIds, limit = 20, offset = 0 } = options;
  const conditions = [
    isNull(media.deletedAt),
    ...(mimeType ? [like(media.mimeType, `${mimeType}%`)] : []),
    ...(uploadedBy ? [eq(media.uploadedBy, uploadedBy)] : []),
    ...(uploadedByIds
      ? [uploadedByIds.length > 0 ? inArray(media.uploadedBy, [...uploadedByIds]) : sql`false`]
      : []),
  ];
  return db
    .select()
    .from(media)
    .where(and(...conditions))
    .orderBy(desc(media.createdAt))
    .limit(limit)
    .offset(offset);
}

export async function getMediaById(db: Database, id: string) {
  const result = await db
    .select()
    .from(media)
    .where(and(eq(media.id, id), isNull(media.deletedAt)))
    .limit(1);
  return result[0] ?? null;
}

export async function createMedia(db: Database, data: typeof media.$inferInsert) {
  const result = await db.insert(media).values(data).returning();
  return result[0] ?? null;
}

export async function updateMedia(
  db: Database,
  id: string,
  data: Partial<typeof media.$inferInsert>,
) {
  const result = await db
    .update(media)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(media.id, id))
    .returning();
  return result[0] ?? null;
}

export async function deleteMedia(db: Database, id: string) {
  await db
    .update(media)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(media.id, id), isNull(media.deletedAt)));
}
