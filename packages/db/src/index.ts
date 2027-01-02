/**
 * @revealui/db - Database Package
 *
 * Provides Drizzle ORM schema definitions and database client for RevealUI.
 * Designed for Neon Postgres with pgvector extension.
 *
 * ## Usage
 *
 * ### Core (Schema)
 * ```typescript
 * import { users, sites, pages } from '@revealui/db/schema'
 * ```
 *
 * ### Client
 * ```typescript
 * import { getClient } from '@revealui/db/client'
 * const db = getClient()
 * ```
 *
 * ### Full Package
 * ```typescript
 * import { getClient, users, sites, pages } from '@revealui/db'
 * ```
 */

// Re-export audit stores
export type {
  AuditEntry,
  AuditRowSignable,
  AuditRowSignerFn,
  DrizzleAuditStoreOptions,
} from './audit-store.js';
export { DrizzleAuditStore, isProductionAuditTarget } from './audit-store.js';
export {
  BUDGET_MODES,
  BUDGET_SYSTEM_AGENT_ID,
  type BudgetAuditWriter,
  type BudgetDb,
  type BudgetDecision,
  type BudgetIncidentRef,
  type BudgetLimitConfig,
  type BudgetMode,
  type BudgetRecordInput,
  type BudgetRecordResult,
  type BudgetReserveInput,
  type BudgetScopeRef,
  type BudgetWriteInput,
  configureBudgetLimits,
  configureBudgetsMode,
  crossesHardStop,
  crossesWarn,
  currentBudgetsMode,
  defaultWarnPercent,
  LIFETIME_WINDOW_START,
  normalizeWarnPercent,
  PAPERCLIP_DEFAULT_WARN_PERCENT,
  parseBudgetsMode,
  type ResolveBudgetIncidentInput,
  type ResolveBudgetIncidentResult,
  recordBudgetSpend,
  reserveBudget,
  resolveBudgetIncident,
  warnAmount,
  windowStart,
  wouldExceedHardStop,
} from './budgets/index.js';
// Re-export client utilities
export {
  closeAllPools,
  createClient,
  createRestClient,
  type Database as DatabaseClient,
  type DatabaseConfig,
  type DatabaseTransaction,
  type DatabaseType,
  getClient,
  getDatabaseDriverLabel,
  getPoolMetrics,
  getRestClient,
  getRestPool,
  getTransactionConnection,
  getTransactionContext,
  hasDatabaseConnectionEnv,
  requiresTransactions,
  resetClient,
  schema,
  withReadOnlyRepeatableRead,
  withTransaction,
} from './client/index.js';
// GAP-260 P4-5: per-token JTI denylist
export {
  __resetJtiDenylistForTest,
  getJtiRevocationEpoch,
  isJtiRevoked,
  type JtiRevocationInput,
  JtiRevocationUnavailableError,
  recordJtiRevocations,
} from './license-jti-denylist.js';
export {
  applyLicenseOperation,
  findLicenseOperation,
  type LicenseOperationDescriptor,
  LicenseOperationDescriptorSchema,
  type LicenseOperationInput,
  type LicenseOperationResult,
  LicensePromotionIdentitySchema,
  LicensePromotionSchema,
} from './license-operations.js';
// Re-export saga module
export type {
  SagaContext,
  SagaOptions,
  SagaResult,
  SagaStep,
} from './saga/index.js';
// Re-export saga module
export {
  executeSaga,
  executeSaga as withSaga,
  idempotentWrite,
  recoverStaleSagas,
  resilientStep,
} from './saga/index.js';
// Re-export everything from core (schema)
export * from './schema/index.js';
// Re-export Database types (legacy public.Tables index; Neon is SSOT)
export type {
  Database,
  TableInsert,
  TableRelationships,
  TableRow,
  TableUpdate,
} from './types/index.js';
// Re-export soft-delete helpers
export { whereActive, withActiveFilter } from './utils/soft-delete.js';
