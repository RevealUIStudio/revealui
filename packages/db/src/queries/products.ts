/**
 * Product database queries
 */

import { and, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '../client/index.js';
import { products } from '../schema/products.js';

/** Count products matching filters (for pagination) */
export interface ProductListFilters {
  status?: string;
  ownerId?: string;
  /** Restrict to products owned by these users. An empty list matches no rows. */
  ownerIds?: readonly string[];
  /**
   * Storefront-preserving scope: published products from any owner, plus
   * products owned by these users. An empty list keeps published products only.
   */
  publishedOrOwnerIds?: readonly string[];
}

function productScopeConditions(options: ProductListFilters) {
  const { ownerIds, publishedOrOwnerIds } = options;
  return [
    ...(ownerIds
      ? [ownerIds.length > 0 ? inArray(products.ownerId, [...ownerIds]) : sql`false`]
      : []),
    ...(publishedOrOwnerIds
      ? [
          publishedOrOwnerIds.length > 0
            ? or(
                eq(products.status, 'published'),
                inArray(products.ownerId, [...publishedOrOwnerIds]),
              )
            : eq(products.status, 'published'),
        ]
      : []),
  ];
}

/** Count products matching filters (for pagination) */
export async function countProducts(db: Database, options: ProductListFilters = {}) {
  const { status, ownerId } = options;
  const conditions = [
    isNull(products.deletedAt),
    ...(status ? [eq(products.status, status)] : []),
    ...(ownerId ? [eq(products.ownerId, ownerId)] : []),
    ...productScopeConditions(options),
  ];
  const result = await db
    .select({ total: count() })
    .from(products)
    .where(and(...conditions));
  return result[0]?.total ?? 0;
}

export async function getAllProducts(
  db: Database,
  options: ProductListFilters & { limit?: number; offset?: number } = {},
) {
  const { status, ownerId, limit = 20, offset = 0 } = options;
  const conditions = [
    isNull(products.deletedAt),
    ...(status ? [eq(products.status, status)] : []),
    ...(ownerId ? [eq(products.ownerId, ownerId)] : []),
    ...productScopeConditions(options),
  ];
  return db
    .select()
    .from(products)
    .where(and(...conditions))
    .orderBy(desc(products.createdAt))
    .limit(limit)
    .offset(offset);
}

export async function getProductById(db: Database, id: string) {
  const result = await db
    .select()
    .from(products)
    .where(and(eq(products.id, id), isNull(products.deletedAt)))
    .limit(1);
  return result[0] ?? null;
}

export async function getProductBySlug(db: Database, slug: string) {
  const result = await db
    .select()
    .from(products)
    .where(and(eq(products.slug, slug), isNull(products.deletedAt)))
    .limit(1);
  return result[0] ?? null;
}

export async function createProduct(db: Database, data: typeof products.$inferInsert) {
  const result = await db.insert(products).values(data).returning();
  return result[0] ?? null;
}

export async function updateProduct(
  db: Database,
  id: string,
  data: Partial<typeof products.$inferInsert>,
) {
  const result = await db
    .update(products)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(products.id, id), isNull(products.deletedAt)))
    .returning();
  return result[0] ?? null;
}

export async function deleteProduct(db: Database, id: string) {
  await db
    .update(products)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(products.id, id), isNull(products.deletedAt)));
}
