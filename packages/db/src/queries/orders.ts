/**
 * Order database queries
 */

import { and, count, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database } from '../client/index.js';
import { orders } from '../schema/products.js';

function activeOrderCondition() {
  return isNull(orders.deletedAt);
}

export interface OrderListFilters {
  customerId?: string;
  /** Restrict to orders placed by these customers. An empty list matches no rows. */
  customerIds?: readonly string[];
  status?: string;
}

function orderScopeConditions(options: OrderListFilters) {
  const { customerIds } = options;
  return customerIds
    ? [customerIds.length > 0 ? inArray(orders.customerId, [...customerIds]) : sql`false`]
    : [];
}

/** Count orders matching filters (for pagination) */
export async function countOrders(db: Database, options: OrderListFilters = {}) {
  const { customerId, status } = options;
  const conditions = [
    ...(customerId ? [eq(orders.customerId, customerId)] : []),
    ...orderScopeConditions(options),
    ...(status ? [eq(orders.status, status)] : []),
  ];
  const result = await db
    .select({ total: count() })
    .from(orders)
    .where(and(activeOrderCondition(), ...conditions));
  return result[0]?.total ?? 0;
}

export async function getAllOrders(
  db: Database,
  options: OrderListFilters & { limit?: number; offset?: number } = {},
) {
  const { customerId, status, limit = 20, offset = 0 } = options;
  const conditions = [
    ...(customerId ? [eq(orders.customerId, customerId)] : []),
    ...orderScopeConditions(options),
    ...(status ? [eq(orders.status, status)] : []),
  ];
  return db
    .select()
    .from(orders)
    .where(and(activeOrderCondition(), ...conditions))
    .orderBy(desc(orders.createdAt), orders.id)
    .limit(limit)
    .offset(offset);
}

export async function listOrders(
  db: Database,
  options: { limit: number; offset: number; filter?: SQL; sort?: SQL[] },
) {
  const { limit, offset, filter, sort = [] } = options;
  const where = and(isNull(orders.deletedAt), filter);
  const rows = await db
    .select()
    .from(orders)
    .where(where)
    .orderBy(...sort, desc(orders.createdAt), orders.id)
    .limit(limit)
    .offset(offset);
  const [{ total = 0 } = { total: 0 }] = await db
    .select({ total: count() })
    .from(orders)
    .where(where);
  return { rows, total };
}

export async function getOrderById(db: Database, id: string) {
  const result = await db
    .select()
    .from(orders)
    .where(and(activeOrderCondition(), eq(orders.id, id)))
    .limit(1);
  return result[0] ?? null;
}

export async function createOrder(db: Database, data: typeof orders.$inferInsert) {
  const result = await db.insert(orders).values(data).returning();
  return result[0] ?? null;
}

export async function updateOrder(
  db: Database,
  id: string,
  data: Partial<typeof orders.$inferInsert>,
) {
  const result = await db
    .update(orders)
    .set({ ...data, updatedAt: new Date() })
    .where(and(activeOrderCondition(), eq(orders.id, id)))
    .returning();
  return result[0] ?? null;
}
