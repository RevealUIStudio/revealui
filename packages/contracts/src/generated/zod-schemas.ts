/**
 * Auto-generated Zod schemas from Drizzle
 *
 * DO NOT EDIT - Regenerate with: pnpm generate:all
 *
 * This file provides Zod schemas for all database tables, generated
 * directly from Drizzle table definitions using drizzle-zod.
 * These schemas are used for runtime validation and form the base
 * for entity contracts in @revealui/contracts/entities.
 */

import { type BuildSchema, createInsertSchema, createSelectSchema } from 'drizzle-zod'
import type { z } from 'zod'
import * as tables from '@revealui/db/schema'

// =============================================================================
// AccountEntitlements Schemas
// =============================================================================

/**
 * Zod schema for selecting accountEntitlements rows from database
 * Generated from Drizzle table definition: tables.accountEntitlements
 */
export const AccountEntitlementsSelectSchema: BuildSchema<'select', typeof tables.accountEntitlements['_']['columns'], undefined, undefined> = createSelectSchema(tables.accountEntitlements)

/**
 * Zod schema for inserting accountEntitlements rows to database
 * Generated from Drizzle table definition: tables.accountEntitlements
 */
export const AccountEntitlementsInsertSchema: BuildSchema<'insert', typeof tables.accountEntitlements['_']['columns'], undefined, undefined> = createInsertSchema(tables.accountEntitlements)

/**
 * TypeScript type for accountEntitlements row (Select)
 */
export type AccountEntitlementsRow = z.infer<typeof AccountEntitlementsSelectSchema>

/**
 * TypeScript type for accountEntitlements insert
 */
export type AccountEntitlementsInsert = z.infer<typeof AccountEntitlementsInsertSchema>

// =============================================================================
// AccountMarginDaily Schemas
// =============================================================================

/**
 * Zod schema for selecting accountMarginDaily rows from database
 * Generated from Drizzle table definition: tables.accountMarginDaily
 */
export const AccountMarginDailySelectSchema: BuildSchema<'select', typeof tables.accountMarginDaily['_']['columns'], undefined, undefined> = createSelectSchema(tables.accountMarginDaily)

/**
 * Zod schema for inserting accountMarginDaily rows to database
 * Generated from Drizzle table definition: tables.accountMarginDaily
 */
export const AccountMarginDailyInsertSchema: BuildSchema<'insert', typeof tables.accountMarginDaily['_']['columns'], undefined, undefined> = createInsertSchema(tables.accountMarginDaily)

/**
 * TypeScript type for accountMarginDaily row (Select)
 */
export type AccountMarginDailyRow = z.infer<typeof AccountMarginDailySelectSchema>

/**
 * TypeScript type for accountMarginDaily insert
 */
export type AccountMarginDailyInsert = z.infer<typeof AccountMarginDailyInsertSchema>

// =============================================================================
// AccountMemberships Schemas
// =============================================================================

/**
 * Zod schema for selecting accountMemberships rows from database
 * Generated from Drizzle table definition: tables.accountMemberships
 */
export const AccountMembershipsSelectSchema: BuildSchema<'select', typeof tables.accountMemberships['_']['columns'], undefined, undefined> = createSelectSchema(tables.accountMemberships)

/**
 * Zod schema for inserting accountMemberships rows to database
 * Generated from Drizzle table definition: tables.accountMemberships
 */
export const AccountMembershipsInsertSchema: BuildSchema<'insert', typeof tables.accountMemberships['_']['columns'], undefined, undefined> = createInsertSchema(tables.accountMemberships)

/**
 * TypeScript type for accountMemberships row (Select)
 */
export type AccountMembershipsRow = z.infer<typeof AccountMembershipsSelectSchema>

/**
 * TypeScript type for accountMemberships insert
 */
export type AccountMembershipsInsert = z.infer<typeof AccountMembershipsInsertSchema>

// =============================================================================
// Accounts Schemas
// =============================================================================

/**
 * Zod schema for selecting accounts rows from database
 * Generated from Drizzle table definition: tables.accounts
 */
export const AccountsSelectSchema: BuildSchema<'select', typeof tables.accounts['_']['columns'], undefined, undefined> = createSelectSchema(tables.accounts)

/**
 * Zod schema for inserting accounts rows to database
 * Generated from Drizzle table definition: tables.accounts
 */
export const AccountsInsertSchema: BuildSchema<'insert', typeof tables.accounts['_']['columns'], undefined, undefined> = createInsertSchema(tables.accounts)

/**
 * TypeScript type for accounts row (Select)
 */
export type AccountsRow = z.infer<typeof AccountsSelectSchema>

/**
 * TypeScript type for accounts insert
 */
export type AccountsInsert = z.infer<typeof AccountsInsertSchema>

// =============================================================================
// AccountSsoProviders Schemas
// =============================================================================

/**
 * Zod schema for selecting accountSsoProviders rows from database
 * Generated from Drizzle table definition: tables.accountSsoProviders
 */
export const AccountSsoProvidersSelectSchema: BuildSchema<'select', typeof tables.accountSsoProviders['_']['columns'], undefined, undefined> = createSelectSchema(tables.accountSsoProviders)

/**
 * Zod schema for inserting accountSsoProviders rows to database
 * Generated from Drizzle table definition: tables.accountSsoProviders
 */
export const AccountSsoProvidersInsertSchema: BuildSchema<'insert', typeof tables.accountSsoProviders['_']['columns'], undefined, undefined> = createInsertSchema(tables.accountSsoProviders)

/**
 * TypeScript type for accountSsoProviders row (Select)
 */
export type AccountSsoProvidersRow = z.infer<typeof AccountSsoProvidersSelectSchema>

/**
 * TypeScript type for accountSsoProviders insert
 */
export type AccountSsoProvidersInsert = z.infer<typeof AccountSsoProvidersInsertSchema>

// =============================================================================
// AccountSubscriptions Schemas
// =============================================================================

/**
 * Zod schema for selecting accountSubscriptions rows from database
 * Generated from Drizzle table definition: tables.accountSubscriptions
 */
export const AccountSubscriptionsSelectSchema: BuildSchema<'select', typeof tables.accountSubscriptions['_']['columns'], undefined, undefined> = createSelectSchema(tables.accountSubscriptions)

/**
 * Zod schema for inserting accountSubscriptions rows to database
 * Generated from Drizzle table definition: tables.accountSubscriptions
 */
export const AccountSubscriptionsInsertSchema: BuildSchema<'insert', typeof tables.accountSubscriptions['_']['columns'], undefined, undefined> = createInsertSchema(tables.accountSubscriptions)

/**
 * TypeScript type for accountSubscriptions row (Select)
 */
export type AccountSubscriptionsRow = z.infer<typeof AccountSubscriptionsSelectSchema>

/**
 * TypeScript type for accountSubscriptions insert
 */
export type AccountSubscriptionsInsert = z.infer<typeof AccountSubscriptionsInsertSchema>

// =============================================================================
// AdmissionWaitlist Schemas
// =============================================================================

/**
 * Zod schema for selecting admissionWaitlist rows from database
 * Generated from Drizzle table definition: tables.admissionWaitlist
 */
export const AdmissionWaitlistSelectSchema: BuildSchema<'select', typeof tables.admissionWaitlist['_']['columns'], undefined, undefined> = createSelectSchema(tables.admissionWaitlist)

/**
 * Zod schema for inserting admissionWaitlist rows to database
 * Generated from Drizzle table definition: tables.admissionWaitlist
 */
export const AdmissionWaitlistInsertSchema: BuildSchema<'insert', typeof tables.admissionWaitlist['_']['columns'], undefined, undefined> = createInsertSchema(tables.admissionWaitlist)

/**
 * TypeScript type for admissionWaitlist row (Select)
 */
export type AdmissionWaitlistRow = z.infer<typeof AdmissionWaitlistSelectSchema>

/**
 * TypeScript type for admissionWaitlist insert
 */
export type AdmissionWaitlistInsert = z.infer<typeof AdmissionWaitlistInsertSchema>

// =============================================================================
// AgentActions Schemas
// =============================================================================

/**
 * Zod schema for selecting agentActions rows from database
 * Generated from Drizzle table definition: tables.agentActions
 */
export const AgentActionsSelectSchema: BuildSchema<'select', typeof tables.agentActions['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentActions)

/**
 * Zod schema for inserting agentActions rows to database
 * Generated from Drizzle table definition: tables.agentActions
 */
export const AgentActionsInsertSchema: BuildSchema<'insert', typeof tables.agentActions['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentActions)

/**
 * TypeScript type for agentActions row (Select)
 */
export type AgentActionsRow = z.infer<typeof AgentActionsSelectSchema>

/**
 * TypeScript type for agentActions insert
 */
export type AgentActionsInsert = z.infer<typeof AgentActionsInsertSchema>

// =============================================================================
// AgentContexts Schemas
// =============================================================================

/**
 * Zod schema for selecting agentContexts rows from database
 * Generated from Drizzle table definition: tables.agentContexts
 */
export const AgentContextsSelectSchema: BuildSchema<'select', typeof tables.agentContexts['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentContexts)

/**
 * Zod schema for inserting agentContexts rows to database
 * Generated from Drizzle table definition: tables.agentContexts
 */
export const AgentContextsInsertSchema: BuildSchema<'insert', typeof tables.agentContexts['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentContexts)

/**
 * TypeScript type for agentContexts row (Select)
 */
export type AgentContextsRow = z.infer<typeof AgentContextsSelectSchema>

/**
 * TypeScript type for agentContexts insert
 */
export type AgentContextsInsert = z.infer<typeof AgentContextsInsertSchema>

// =============================================================================
// AgentCreditBalance Schemas
// =============================================================================

/**
 * Zod schema for selecting agentCreditBalance rows from database
 * Generated from Drizzle table definition: tables.agentCreditBalance
 */
export const AgentCreditBalanceSelectSchema: BuildSchema<'select', typeof tables.agentCreditBalance['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentCreditBalance)

/**
 * Zod schema for inserting agentCreditBalance rows to database
 * Generated from Drizzle table definition: tables.agentCreditBalance
 */
export const AgentCreditBalanceInsertSchema: BuildSchema<'insert', typeof tables.agentCreditBalance['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentCreditBalance)

/**
 * TypeScript type for agentCreditBalance row (Select)
 */
export type AgentCreditBalanceRow = z.infer<typeof AgentCreditBalanceSelectSchema>

/**
 * TypeScript type for agentCreditBalance insert
 */
export type AgentCreditBalanceInsert = z.infer<typeof AgentCreditBalanceInsertSchema>

// =============================================================================
// AgentCreditEvents Schemas
// =============================================================================

/**
 * Zod schema for selecting agentCreditEvents rows from database
 * Generated from Drizzle table definition: tables.agentCreditEvents
 */
export const AgentCreditEventsSelectSchema: BuildSchema<'select', typeof tables.agentCreditEvents['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentCreditEvents)

/**
 * Zod schema for inserting agentCreditEvents rows to database
 * Generated from Drizzle table definition: tables.agentCreditEvents
 */
export const AgentCreditEventsInsertSchema: BuildSchema<'insert', typeof tables.agentCreditEvents['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentCreditEvents)

/**
 * TypeScript type for agentCreditEvents row (Select)
 */
export type AgentCreditEventsRow = z.infer<typeof AgentCreditEventsSelectSchema>

/**
 * TypeScript type for agentCreditEvents insert
 */
export type AgentCreditEventsInsert = z.infer<typeof AgentCreditEventsInsertSchema>

// =============================================================================
// AgentMemories Schemas
// =============================================================================

/**
 * Zod schema for selecting agentMemories rows from database
 * Generated from Drizzle table definition: tables.agentMemories
 */
export const AgentMemoriesSelectSchema: BuildSchema<'select', typeof tables.agentMemories['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentMemories)

/**
 * Zod schema for inserting agentMemories rows to database
 * Generated from Drizzle table definition: tables.agentMemories
 */
export const AgentMemoriesInsertSchema: BuildSchema<'insert', typeof tables.agentMemories['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentMemories)

/**
 * TypeScript type for agentMemories row (Select)
 */
export type AgentMemoriesRow = z.infer<typeof AgentMemoriesSelectSchema>

/**
 * TypeScript type for agentMemories insert
 */
export type AgentMemoriesInsert = z.infer<typeof AgentMemoriesInsertSchema>

// =============================================================================
// AgentReviews Schemas
// =============================================================================

/**
 * Zod schema for selecting agentReviews rows from database
 * Generated from Drizzle table definition: tables.agentReviews
 */
export const AgentReviewsSelectSchema: BuildSchema<'select', typeof tables.agentReviews['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentReviews)

/**
 * Zod schema for inserting agentReviews rows to database
 * Generated from Drizzle table definition: tables.agentReviews
 */
export const AgentReviewsInsertSchema: BuildSchema<'insert', typeof tables.agentReviews['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentReviews)

/**
 * TypeScript type for agentReviews row (Select)
 */
export type AgentReviewsRow = z.infer<typeof AgentReviewsSelectSchema>

/**
 * TypeScript type for agentReviews insert
 */
export type AgentReviewsInsert = z.infer<typeof AgentReviewsInsertSchema>

// =============================================================================
// AgentSkills Schemas
// =============================================================================

/**
 * Zod schema for selecting agentSkills rows from database
 * Generated from Drizzle table definition: tables.agentSkills
 */
export const AgentSkillsSelectSchema: BuildSchema<'select', typeof tables.agentSkills['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentSkills)

/**
 * Zod schema for inserting agentSkills rows to database
 * Generated from Drizzle table definition: tables.agentSkills
 */
export const AgentSkillsInsertSchema: BuildSchema<'insert', typeof tables.agentSkills['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentSkills)

/**
 * TypeScript type for agentSkills row (Select)
 */
export type AgentSkillsRow = z.infer<typeof AgentSkillsSelectSchema>

/**
 * TypeScript type for agentSkills insert
 */
export type AgentSkillsInsert = z.infer<typeof AgentSkillsInsertSchema>

// =============================================================================
// AgentTaskUsage Schemas
// =============================================================================

/**
 * Zod schema for selecting agentTaskUsage rows from database
 * Generated from Drizzle table definition: tables.agentTaskUsage
 */
export const AgentTaskUsageSelectSchema: BuildSchema<'select', typeof tables.agentTaskUsage['_']['columns'], undefined, undefined> = createSelectSchema(tables.agentTaskUsage)

/**
 * Zod schema for inserting agentTaskUsage rows to database
 * Generated from Drizzle table definition: tables.agentTaskUsage
 */
export const AgentTaskUsageInsertSchema: BuildSchema<'insert', typeof tables.agentTaskUsage['_']['columns'], undefined, undefined> = createInsertSchema(tables.agentTaskUsage)

/**
 * TypeScript type for agentTaskUsage row (Select)
 */
export type AgentTaskUsageRow = z.infer<typeof AgentTaskUsageSelectSchema>

/**
 * TypeScript type for agentTaskUsage insert
 */
export type AgentTaskUsageInsert = z.infer<typeof AgentTaskUsageInsertSchema>

// =============================================================================
// AiMemorySessions Schemas
// =============================================================================

/**
 * Zod schema for selecting aiMemorySessions rows from database
 * Generated from Drizzle table definition: tables.aiMemorySessions
 */
export const AiMemorySessionsSelectSchema: BuildSchema<'select', typeof tables.aiMemorySessions['_']['columns'], undefined, undefined> = createSelectSchema(tables.aiMemorySessions)

/**
 * Zod schema for inserting aiMemorySessions rows to database
 * Generated from Drizzle table definition: tables.aiMemorySessions
 */
export const AiMemorySessionsInsertSchema: BuildSchema<'insert', typeof tables.aiMemorySessions['_']['columns'], undefined, undefined> = createInsertSchema(tables.aiMemorySessions)

/**
 * TypeScript type for aiMemorySessions row (Select)
 */
export type AiMemorySessionsRow = z.infer<typeof AiMemorySessionsSelectSchema>

/**
 * TypeScript type for aiMemorySessions insert
 */
export type AiMemorySessionsInsert = z.infer<typeof AiMemorySessionsInsertSchema>

// =============================================================================
// AppLogs Schemas
// =============================================================================

/**
 * Zod schema for selecting appLogs rows from database
 * Generated from Drizzle table definition: tables.appLogs
 */
export const AppLogsSelectSchema: BuildSchema<'select', typeof tables.appLogs['_']['columns'], undefined, undefined> = createSelectSchema(tables.appLogs)

/**
 * Zod schema for inserting appLogs rows to database
 * Generated from Drizzle table definition: tables.appLogs
 */
export const AppLogsInsertSchema: BuildSchema<'insert', typeof tables.appLogs['_']['columns'], undefined, undefined> = createInsertSchema(tables.appLogs)

/**
 * TypeScript type for appLogs row (Select)
 */
export type AppLogsRow = z.infer<typeof AppLogsSelectSchema>

/**
 * TypeScript type for appLogs insert
 */
export type AppLogsInsert = z.infer<typeof AppLogsInsertSchema>

// =============================================================================
// AuditAnchors Schemas
// =============================================================================

/**
 * Zod schema for selecting auditAnchors rows from database
 * Generated from Drizzle table definition: tables.auditAnchors
 */
export const AuditAnchorsSelectSchema: BuildSchema<'select', typeof tables.auditAnchors['_']['columns'], undefined, undefined> = createSelectSchema(tables.auditAnchors)

/**
 * Zod schema for inserting auditAnchors rows to database
 * Generated from Drizzle table definition: tables.auditAnchors
 */
export const AuditAnchorsInsertSchema: BuildSchema<'insert', typeof tables.auditAnchors['_']['columns'], undefined, undefined> = createInsertSchema(tables.auditAnchors)

/**
 * TypeScript type for auditAnchors row (Select)
 */
export type AuditAnchorsRow = z.infer<typeof AuditAnchorsSelectSchema>

/**
 * TypeScript type for auditAnchors insert
 */
export type AuditAnchorsInsert = z.infer<typeof AuditAnchorsInsertSchema>

// =============================================================================
// AuditLog Schemas
// =============================================================================

/**
 * Zod schema for selecting auditLog rows from database
 * Generated from Drizzle table definition: tables.auditLog
 */
export const AuditLogSelectSchema: BuildSchema<'select', typeof tables.auditLog['_']['columns'], undefined, undefined> = createSelectSchema(tables.auditLog)

/**
 * Zod schema for inserting auditLog rows to database
 * Generated from Drizzle table definition: tables.auditLog
 */
export const AuditLogInsertSchema: BuildSchema<'insert', typeof tables.auditLog['_']['columns'], undefined, undefined> = createInsertSchema(tables.auditLog)

/**
 * TypeScript type for auditLog row (Select)
 */
export type AuditLogRow = z.infer<typeof AuditLogSelectSchema>

/**
 * TypeScript type for auditLog insert
 */
export type AuditLogInsert = z.infer<typeof AuditLogInsertSchema>

// =============================================================================
// BillingCatalog Schemas
// =============================================================================

/**
 * Zod schema for selecting billingCatalog rows from database
 * Generated from Drizzle table definition: tables.billingCatalog
 */
export const BillingCatalogSelectSchema: BuildSchema<'select', typeof tables.billingCatalog['_']['columns'], undefined, undefined> = createSelectSchema(tables.billingCatalog)

/**
 * Zod schema for inserting billingCatalog rows to database
 * Generated from Drizzle table definition: tables.billingCatalog
 */
export const BillingCatalogInsertSchema: BuildSchema<'insert', typeof tables.billingCatalog['_']['columns'], undefined, undefined> = createInsertSchema(tables.billingCatalog)

/**
 * TypeScript type for billingCatalog row (Select)
 */
export type BillingCatalogRow = z.infer<typeof BillingCatalogSelectSchema>

/**
 * TypeScript type for billingCatalog insert
 */
export type BillingCatalogInsert = z.infer<typeof BillingCatalogInsertSchema>

// =============================================================================
// BoardColumns Schemas
// =============================================================================

/**
 * Zod schema for selecting boardColumns rows from database
 * Generated from Drizzle table definition: tables.boardColumns
 */
export const BoardColumnsSelectSchema: BuildSchema<'select', typeof tables.boardColumns['_']['columns'], undefined, undefined> = createSelectSchema(tables.boardColumns)

/**
 * Zod schema for inserting boardColumns rows to database
 * Generated from Drizzle table definition: tables.boardColumns
 */
export const BoardColumnsInsertSchema: BuildSchema<'insert', typeof tables.boardColumns['_']['columns'], undefined, undefined> = createInsertSchema(tables.boardColumns)

/**
 * TypeScript type for boardColumns row (Select)
 */
export type BoardColumnsRow = z.infer<typeof BoardColumnsSelectSchema>

/**
 * TypeScript type for boardColumns insert
 */
export type BoardColumnsInsert = z.infer<typeof BoardColumnsInsertSchema>

// =============================================================================
// Boards Schemas
// =============================================================================

/**
 * Zod schema for selecting boards rows from database
 * Generated from Drizzle table definition: tables.boards
 */
export const BoardsSelectSchema: BuildSchema<'select', typeof tables.boards['_']['columns'], undefined, undefined> = createSelectSchema(tables.boards)

/**
 * Zod schema for inserting boards rows to database
 * Generated from Drizzle table definition: tables.boards
 */
export const BoardsInsertSchema: BuildSchema<'insert', typeof tables.boards['_']['columns'], undefined, undefined> = createInsertSchema(tables.boards)

/**
 * TypeScript type for boards row (Select)
 */
export type BoardsRow = z.infer<typeof BoardsSelectSchema>

/**
 * TypeScript type for boards insert
 */
export type BoardsInsert = z.infer<typeof BoardsInsertSchema>

// =============================================================================
// BudgetIncidents Schemas
// =============================================================================

/**
 * Zod schema for selecting budgetIncidents rows from database
 * Generated from Drizzle table definition: tables.budgetIncidents
 */
export const BudgetIncidentsSelectSchema: BuildSchema<'select', typeof tables.budgetIncidents['_']['columns'], undefined, undefined> = createSelectSchema(tables.budgetIncidents)

/**
 * Zod schema for inserting budgetIncidents rows to database
 * Generated from Drizzle table definition: tables.budgetIncidents
 */
export const BudgetIncidentsInsertSchema: BuildSchema<'insert', typeof tables.budgetIncidents['_']['columns'], undefined, undefined> = createInsertSchema(tables.budgetIncidents)

/**
 * TypeScript type for budgetIncidents row (Select)
 */
export type BudgetIncidentsRow = z.infer<typeof BudgetIncidentsSelectSchema>

/**
 * TypeScript type for budgetIncidents insert
 */
export type BudgetIncidentsInsert = z.infer<typeof BudgetIncidentsInsertSchema>

// =============================================================================
// BudgetLedgers Schemas
// =============================================================================

/**
 * Zod schema for selecting budgetLedgers rows from database
 * Generated from Drizzle table definition: tables.budgetLedgers
 */
export const BudgetLedgersSelectSchema: BuildSchema<'select', typeof tables.budgetLedgers['_']['columns'], undefined, undefined> = createSelectSchema(tables.budgetLedgers)

/**
 * Zod schema for inserting budgetLedgers rows to database
 * Generated from Drizzle table definition: tables.budgetLedgers
 */
export const BudgetLedgersInsertSchema: BuildSchema<'insert', typeof tables.budgetLedgers['_']['columns'], undefined, undefined> = createInsertSchema(tables.budgetLedgers)

/**
 * TypeScript type for budgetLedgers row (Select)
 */
export type BudgetLedgersRow = z.infer<typeof BudgetLedgersSelectSchema>

/**
 * TypeScript type for budgetLedgers insert
 */
export type BudgetLedgersInsert = z.infer<typeof BudgetLedgersInsertSchema>

// =============================================================================
// BudgetPolicies Schemas
// =============================================================================

/**
 * Zod schema for selecting budgetPolicies rows from database
 * Generated from Drizzle table definition: tables.budgetPolicies
 */
export const BudgetPoliciesSelectSchema: BuildSchema<'select', typeof tables.budgetPolicies['_']['columns'], undefined, undefined> = createSelectSchema(tables.budgetPolicies)

/**
 * Zod schema for inserting budgetPolicies rows to database
 * Generated from Drizzle table definition: tables.budgetPolicies
 */
export const BudgetPoliciesInsertSchema: BuildSchema<'insert', typeof tables.budgetPolicies['_']['columns'], undefined, undefined> = createInsertSchema(tables.budgetPolicies)

/**
 * TypeScript type for budgetPolicies row (Select)
 */
export type BudgetPoliciesRow = z.infer<typeof BudgetPoliciesSelectSchema>

/**
 * TypeScript type for budgetPolicies insert
 */
export type BudgetPoliciesInsert = z.infer<typeof BudgetPoliciesInsertSchema>

// =============================================================================
// Categories Schemas
// =============================================================================

/**
 * Zod schema for selecting categories rows from database
 * Generated from Drizzle table definition: tables.categories
 */
export const CategoriesSelectSchema: BuildSchema<'select', typeof tables.categories['_']['columns'], undefined, undefined> = createSelectSchema(tables.categories)

/**
 * Zod schema for inserting categories rows to database
 * Generated from Drizzle table definition: tables.categories
 */
export const CategoriesInsertSchema: BuildSchema<'insert', typeof tables.categories['_']['columns'], undefined, undefined> = createInsertSchema(tables.categories)

/**
 * TypeScript type for categories row (Select)
 */
export type CategoriesRow = z.infer<typeof CategoriesSelectSchema>

/**
 * TypeScript type for categories insert
 */
export type CategoriesInsert = z.infer<typeof CategoriesInsertSchema>

// =============================================================================
// CircuitBreakerState Schemas
// =============================================================================

/**
 * Zod schema for selecting circuitBreakerState rows from database
 * Generated from Drizzle table definition: tables.circuitBreakerState
 */
export const CircuitBreakerStateSelectSchema: BuildSchema<'select', typeof tables.circuitBreakerState['_']['columns'], undefined, undefined> = createSelectSchema(tables.circuitBreakerState)

/**
 * Zod schema for inserting circuitBreakerState rows to database
 * Generated from Drizzle table definition: tables.circuitBreakerState
 */
export const CircuitBreakerStateInsertSchema: BuildSchema<'insert', typeof tables.circuitBreakerState['_']['columns'], undefined, undefined> = createInsertSchema(tables.circuitBreakerState)

/**
 * TypeScript type for circuitBreakerState row (Select)
 */
export type CircuitBreakerStateRow = z.infer<typeof CircuitBreakerStateSelectSchema>

/**
 * TypeScript type for circuitBreakerState insert
 */
export type CircuitBreakerStateInsert = z.infer<typeof CircuitBreakerStateInsertSchema>

// =============================================================================
// CodeProvenance Schemas
// =============================================================================

/**
 * Zod schema for selecting codeProvenance rows from database
 * Generated from Drizzle table definition: tables.codeProvenance
 */
export const CodeProvenanceSelectSchema: BuildSchema<'select', typeof tables.codeProvenance['_']['columns'], undefined, undefined> = createSelectSchema(tables.codeProvenance)

/**
 * Zod schema for inserting codeProvenance rows to database
 * Generated from Drizzle table definition: tables.codeProvenance
 */
export const CodeProvenanceInsertSchema: BuildSchema<'insert', typeof tables.codeProvenance['_']['columns'], undefined, undefined> = createInsertSchema(tables.codeProvenance)

/**
 * TypeScript type for codeProvenance row (Select)
 */
export type CodeProvenanceRow = z.infer<typeof CodeProvenanceSelectSchema>

/**
 * TypeScript type for codeProvenance insert
 */
export type CodeProvenanceInsert = z.infer<typeof CodeProvenanceInsertSchema>

// =============================================================================
// CodeReviews Schemas
// =============================================================================

/**
 * Zod schema for selecting codeReviews rows from database
 * Generated from Drizzle table definition: tables.codeReviews
 */
export const CodeReviewsSelectSchema: BuildSchema<'select', typeof tables.codeReviews['_']['columns'], undefined, undefined> = createSelectSchema(tables.codeReviews)

/**
 * Zod schema for inserting codeReviews rows to database
 * Generated from Drizzle table definition: tables.codeReviews
 */
export const CodeReviewsInsertSchema: BuildSchema<'insert', typeof tables.codeReviews['_']['columns'], undefined, undefined> = createInsertSchema(tables.codeReviews)

/**
 * TypeScript type for codeReviews row (Select)
 */
export type CodeReviewsRow = z.infer<typeof CodeReviewsSelectSchema>

/**
 * TypeScript type for codeReviews insert
 */
export type CodeReviewsInsert = z.infer<typeof CodeReviewsInsertSchema>

// =============================================================================
// CollabEdits Schemas
// =============================================================================

/**
 * Zod schema for selecting collabEdits rows from database
 * Generated from Drizzle table definition: tables.collabEdits
 */
export const CollabEditsSelectSchema: BuildSchema<'select', typeof tables.collabEdits['_']['columns'], undefined, undefined> = createSelectSchema(tables.collabEdits)

/**
 * Zod schema for inserting collabEdits rows to database
 * Generated from Drizzle table definition: tables.collabEdits
 */
export const CollabEditsInsertSchema: BuildSchema<'insert', typeof tables.collabEdits['_']['columns'], undefined, undefined> = createInsertSchema(tables.collabEdits)

/**
 * TypeScript type for collabEdits row (Select)
 */
export type CollabEditsRow = z.infer<typeof CollabEditsSelectSchema>

/**
 * TypeScript type for collabEdits insert
 */
export type CollabEditsInsert = z.infer<typeof CollabEditsInsertSchema>

// =============================================================================
// Contents Schemas
// =============================================================================

/**
 * Zod schema for selecting contents rows from database
 * Generated from Drizzle table definition: tables.contents
 */
export const ContentsSelectSchema: BuildSchema<'select', typeof tables.contents['_']['columns'], undefined, undefined> = createSelectSchema(tables.contents)

/**
 * Zod schema for inserting contents rows to database
 * Generated from Drizzle table definition: tables.contents
 */
export const ContentsInsertSchema: BuildSchema<'insert', typeof tables.contents['_']['columns'], undefined, undefined> = createInsertSchema(tables.contents)

/**
 * TypeScript type for contents row (Select)
 */
export type ContentsRow = z.infer<typeof ContentsSelectSchema>

/**
 * TypeScript type for contents insert
 */
export type ContentsInsert = z.infer<typeof ContentsInsertSchema>

// =============================================================================
// Conversations Schemas
// =============================================================================

/**
 * Zod schema for selecting conversations rows from database
 * Generated from Drizzle table definition: tables.conversations
 */
export const ConversationsSelectSchema: BuildSchema<'select', typeof tables.conversations['_']['columns'], undefined, undefined> = createSelectSchema(tables.conversations)

/**
 * Zod schema for inserting conversations rows to database
 * Generated from Drizzle table definition: tables.conversations
 */
export const ConversationsInsertSchema: BuildSchema<'insert', typeof tables.conversations['_']['columns'], undefined, undefined> = createInsertSchema(tables.conversations)

/**
 * TypeScript type for conversations row (Select)
 */
export type ConversationsRow = z.infer<typeof ConversationsSelectSchema>

/**
 * TypeScript type for conversations insert
 */
export type ConversationsInsert = z.infer<typeof ConversationsInsertSchema>

// =============================================================================
// CoordinationAgents Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationAgents rows from database
 * Generated from Drizzle table definition: tables.coordinationAgents
 */
export const CoordinationAgentsSelectSchema: BuildSchema<'select', typeof tables.coordinationAgents['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationAgents)

/**
 * Zod schema for inserting coordinationAgents rows to database
 * Generated from Drizzle table definition: tables.coordinationAgents
 */
export const CoordinationAgentsInsertSchema: BuildSchema<'insert', typeof tables.coordinationAgents['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationAgents)

/**
 * TypeScript type for coordinationAgents row (Select)
 */
export type CoordinationAgentsRow = z.infer<typeof CoordinationAgentsSelectSchema>

/**
 * TypeScript type for coordinationAgents insert
 */
export type CoordinationAgentsInsert = z.infer<typeof CoordinationAgentsInsertSchema>

// =============================================================================
// CoordinationEvents Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationEvents rows from database
 * Generated from Drizzle table definition: tables.coordinationEvents
 */
export const CoordinationEventsSelectSchema: BuildSchema<'select', typeof tables.coordinationEvents['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationEvents)

/**
 * Zod schema for inserting coordinationEvents rows to database
 * Generated from Drizzle table definition: tables.coordinationEvents
 */
export const CoordinationEventsInsertSchema: BuildSchema<'insert', typeof tables.coordinationEvents['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationEvents)

/**
 * TypeScript type for coordinationEvents row (Select)
 */
export type CoordinationEventsRow = z.infer<typeof CoordinationEventsSelectSchema>

/**
 * TypeScript type for coordinationEvents insert
 */
export type CoordinationEventsInsert = z.infer<typeof CoordinationEventsInsertSchema>

// =============================================================================
// CoordinationFileClaims Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationFileClaims rows from database
 * Generated from Drizzle table definition: tables.coordinationFileClaims
 */
export const CoordinationFileClaimsSelectSchema: BuildSchema<'select', typeof tables.coordinationFileClaims['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationFileClaims)

/**
 * Zod schema for inserting coordinationFileClaims rows to database
 * Generated from Drizzle table definition: tables.coordinationFileClaims
 */
export const CoordinationFileClaimsInsertSchema: BuildSchema<'insert', typeof tables.coordinationFileClaims['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationFileClaims)

/**
 * TypeScript type for coordinationFileClaims row (Select)
 */
export type CoordinationFileClaimsRow = z.infer<typeof CoordinationFileClaimsSelectSchema>

/**
 * TypeScript type for coordinationFileClaims insert
 */
export type CoordinationFileClaimsInsert = z.infer<typeof CoordinationFileClaimsInsertSchema>

// =============================================================================
// CoordinationMail Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationMail rows from database
 * Generated from Drizzle table definition: tables.coordinationMail
 */
export const CoordinationMailSelectSchema: BuildSchema<'select', typeof tables.coordinationMail['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationMail)

/**
 * Zod schema for inserting coordinationMail rows to database
 * Generated from Drizzle table definition: tables.coordinationMail
 */
export const CoordinationMailInsertSchema: BuildSchema<'insert', typeof tables.coordinationMail['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationMail)

/**
 * TypeScript type for coordinationMail row (Select)
 */
export type CoordinationMailRow = z.infer<typeof CoordinationMailSelectSchema>

/**
 * TypeScript type for coordinationMail insert
 */
export type CoordinationMailInsert = z.infer<typeof CoordinationMailInsertSchema>

// =============================================================================
// CoordinationQueueItems Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationQueueItems rows from database
 * Generated from Drizzle table definition: tables.coordinationQueueItems
 */
export const CoordinationQueueItemsSelectSchema: BuildSchema<'select', typeof tables.coordinationQueueItems['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationQueueItems)

/**
 * Zod schema for inserting coordinationQueueItems rows to database
 * Generated from Drizzle table definition: tables.coordinationQueueItems
 */
export const CoordinationQueueItemsInsertSchema: BuildSchema<'insert', typeof tables.coordinationQueueItems['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationQueueItems)

/**
 * TypeScript type for coordinationQueueItems row (Select)
 */
export type CoordinationQueueItemsRow = z.infer<typeof CoordinationQueueItemsSelectSchema>

/**
 * TypeScript type for coordinationQueueItems insert
 */
export type CoordinationQueueItemsInsert = z.infer<typeof CoordinationQueueItemsInsertSchema>

// =============================================================================
// CoordinationSessions Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationSessions rows from database
 * Generated from Drizzle table definition: tables.coordinationSessions
 */
export const CoordinationSessionsSelectSchema: BuildSchema<'select', typeof tables.coordinationSessions['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationSessions)

/**
 * Zod schema for inserting coordinationSessions rows to database
 * Generated from Drizzle table definition: tables.coordinationSessions
 */
export const CoordinationSessionsInsertSchema: BuildSchema<'insert', typeof tables.coordinationSessions['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationSessions)

/**
 * TypeScript type for coordinationSessions row (Select)
 */
export type CoordinationSessionsRow = z.infer<typeof CoordinationSessionsSelectSchema>

/**
 * TypeScript type for coordinationSessions insert
 */
export type CoordinationSessionsInsert = z.infer<typeof CoordinationSessionsInsertSchema>

// =============================================================================
// CoordinationWorkItems Schemas
// =============================================================================

/**
 * Zod schema for selecting coordinationWorkItems rows from database
 * Generated from Drizzle table definition: tables.coordinationWorkItems
 */
export const CoordinationWorkItemsSelectSchema: BuildSchema<'select', typeof tables.coordinationWorkItems['_']['columns'], undefined, undefined> = createSelectSchema(tables.coordinationWorkItems)

/**
 * Zod schema for inserting coordinationWorkItems rows to database
 * Generated from Drizzle table definition: tables.coordinationWorkItems
 */
export const CoordinationWorkItemsInsertSchema: BuildSchema<'insert', typeof tables.coordinationWorkItems['_']['columns'], undefined, undefined> = createInsertSchema(tables.coordinationWorkItems)

/**
 * TypeScript type for coordinationWorkItems row (Select)
 */
export type CoordinationWorkItemsRow = z.infer<typeof CoordinationWorkItemsSelectSchema>

/**
 * TypeScript type for coordinationWorkItems insert
 */
export type CoordinationWorkItemsInsert = z.infer<typeof CoordinationWorkItemsInsertSchema>

// =============================================================================
// CrdtOperations Schemas
// =============================================================================

/**
 * Zod schema for selecting crdtOperations rows from database
 * Generated from Drizzle table definition: tables.crdtOperations
 */
export const CrdtOperationsSelectSchema: BuildSchema<'select', typeof tables.crdtOperations['_']['columns'], undefined, undefined> = createSelectSchema(tables.crdtOperations)

/**
 * Zod schema for inserting crdtOperations rows to database
 * Generated from Drizzle table definition: tables.crdtOperations
 */
export const CrdtOperationsInsertSchema: BuildSchema<'insert', typeof tables.crdtOperations['_']['columns'], undefined, undefined> = createInsertSchema(tables.crdtOperations)

/**
 * TypeScript type for crdtOperations row (Select)
 */
export type CrdtOperationsRow = z.infer<typeof CrdtOperationsSelectSchema>

/**
 * TypeScript type for crdtOperations insert
 */
export type CrdtOperationsInsert = z.infer<typeof CrdtOperationsInsertSchema>

// =============================================================================
// EditSessionDocs Schemas
// =============================================================================

/**
 * Zod schema for selecting editSessionDocs rows from database
 * Generated from Drizzle table definition: tables.editSessionDocs
 */
export const EditSessionDocsSelectSchema: BuildSchema<'select', typeof tables.editSessionDocs['_']['columns'], undefined, undefined> = createSelectSchema(tables.editSessionDocs)

/**
 * Zod schema for inserting editSessionDocs rows to database
 * Generated from Drizzle table definition: tables.editSessionDocs
 */
export const EditSessionDocsInsertSchema: BuildSchema<'insert', typeof tables.editSessionDocs['_']['columns'], undefined, undefined> = createInsertSchema(tables.editSessionDocs)

/**
 * TypeScript type for editSessionDocs row (Select)
 */
export type EditSessionDocsRow = z.infer<typeof EditSessionDocsSelectSchema>

/**
 * TypeScript type for editSessionDocs insert
 */
export type EditSessionDocsInsert = z.infer<typeof EditSessionDocsInsertSchema>

// =============================================================================
// EditSessionEvents Schemas
// =============================================================================

/**
 * Zod schema for selecting editSessionEvents rows from database
 * Generated from Drizzle table definition: tables.editSessionEvents
 */
export const EditSessionEventsSelectSchema: BuildSchema<'select', typeof tables.editSessionEvents['_']['columns'], undefined, undefined> = createSelectSchema(tables.editSessionEvents)

/**
 * Zod schema for inserting editSessionEvents rows to database
 * Generated from Drizzle table definition: tables.editSessionEvents
 */
export const EditSessionEventsInsertSchema: BuildSchema<'insert', typeof tables.editSessionEvents['_']['columns'], undefined, undefined> = createInsertSchema(tables.editSessionEvents)

/**
 * TypeScript type for editSessionEvents row (Select)
 */
export type EditSessionEventsRow = z.infer<typeof EditSessionEventsSelectSchema>

/**
 * TypeScript type for editSessionEvents insert
 */
export type EditSessionEventsInsert = z.infer<typeof EditSessionEventsInsertSchema>

// =============================================================================
// EditSessions Schemas
// =============================================================================

/**
 * Zod schema for selecting editSessions rows from database
 * Generated from Drizzle table definition: tables.editSessions
 */
export const EditSessionsSelectSchema: BuildSchema<'select', typeof tables.editSessions['_']['columns'], undefined, undefined> = createSelectSchema(tables.editSessions)

/**
 * Zod schema for inserting editSessions rows to database
 * Generated from Drizzle table definition: tables.editSessions
 */
export const EditSessionsInsertSchema: BuildSchema<'insert', typeof tables.editSessions['_']['columns'], undefined, undefined> = createInsertSchema(tables.editSessions)

/**
 * TypeScript type for editSessions row (Select)
 */
export type EditSessionsRow = z.infer<typeof EditSessionsSelectSchema>

/**
 * TypeScript type for editSessions insert
 */
export type EditSessionsInsert = z.infer<typeof EditSessionsInsertSchema>

// =============================================================================
// ErrorEvents Schemas
// =============================================================================

/**
 * Zod schema for selecting errorEvents rows from database
 * Generated from Drizzle table definition: tables.errorEvents
 */
export const ErrorEventsSelectSchema: BuildSchema<'select', typeof tables.errorEvents['_']['columns'], undefined, undefined> = createSelectSchema(tables.errorEvents)

/**
 * Zod schema for inserting errorEvents rows to database
 * Generated from Drizzle table definition: tables.errorEvents
 */
export const ErrorEventsInsertSchema: BuildSchema<'insert', typeof tables.errorEvents['_']['columns'], undefined, undefined> = createInsertSchema(tables.errorEvents)

/**
 * TypeScript type for errorEvents row (Select)
 */
export type ErrorEventsRow = z.infer<typeof ErrorEventsSelectSchema>

/**
 * TypeScript type for errorEvents insert
 */
export type ErrorEventsInsert = z.infer<typeof ErrorEventsInsertSchema>

// =============================================================================
// Events Schemas
// =============================================================================

/**
 * Zod schema for selecting events rows from database
 * Generated from Drizzle table definition: tables.events
 */
export const EventsSelectSchema: BuildSchema<'select', typeof tables.events['_']['columns'], undefined, undefined> = createSelectSchema(tables.events)

/**
 * Zod schema for inserting events rows to database
 * Generated from Drizzle table definition: tables.events
 */
export const EventsInsertSchema: BuildSchema<'insert', typeof tables.events['_']['columns'], undefined, undefined> = createInsertSchema(tables.events)

/**
 * TypeScript type for events row (Select)
 */
export type EventsRow = z.infer<typeof EventsSelectSchema>

/**
 * TypeScript type for events insert
 */
export type EventsInsert = z.infer<typeof EventsInsertSchema>

// =============================================================================
// FailedAttempts Schemas
// =============================================================================

/**
 * Zod schema for selecting failedAttempts rows from database
 * Generated from Drizzle table definition: tables.failedAttempts
 */
export const FailedAttemptsSelectSchema: BuildSchema<'select', typeof tables.failedAttempts['_']['columns'], undefined, undefined> = createSelectSchema(tables.failedAttempts)

/**
 * Zod schema for inserting failedAttempts rows to database
 * Generated from Drizzle table definition: tables.failedAttempts
 */
export const FailedAttemptsInsertSchema: BuildSchema<'insert', typeof tables.failedAttempts['_']['columns'], undefined, undefined> = createInsertSchema(tables.failedAttempts)

/**
 * TypeScript type for failedAttempts row (Select)
 */
export type FailedAttemptsRow = z.infer<typeof FailedAttemptsSelectSchema>

/**
 * TypeScript type for failedAttempts insert
 */
export type FailedAttemptsInsert = z.infer<typeof FailedAttemptsInsertSchema>

// =============================================================================
// GdprBreaches Schemas
// =============================================================================

/**
 * Zod schema for selecting gdprBreaches rows from database
 * Generated from Drizzle table definition: tables.gdprBreaches
 */
export const GdprBreachesSelectSchema: BuildSchema<'select', typeof tables.gdprBreaches['_']['columns'], undefined, undefined> = createSelectSchema(tables.gdprBreaches)

/**
 * Zod schema for inserting gdprBreaches rows to database
 * Generated from Drizzle table definition: tables.gdprBreaches
 */
export const GdprBreachesInsertSchema: BuildSchema<'insert', typeof tables.gdprBreaches['_']['columns'], undefined, undefined> = createInsertSchema(tables.gdprBreaches)

/**
 * TypeScript type for gdprBreaches row (Select)
 */
export type GdprBreachesRow = z.infer<typeof GdprBreachesSelectSchema>

/**
 * TypeScript type for gdprBreaches insert
 */
export type GdprBreachesInsert = z.infer<typeof GdprBreachesInsertSchema>

// =============================================================================
// GdprConsents Schemas
// =============================================================================

/**
 * Zod schema for selecting gdprConsents rows from database
 * Generated from Drizzle table definition: tables.gdprConsents
 */
export const GdprConsentsSelectSchema: BuildSchema<'select', typeof tables.gdprConsents['_']['columns'], undefined, undefined> = createSelectSchema(tables.gdprConsents)

/**
 * Zod schema for inserting gdprConsents rows to database
 * Generated from Drizzle table definition: tables.gdprConsents
 */
export const GdprConsentsInsertSchema: BuildSchema<'insert', typeof tables.gdprConsents['_']['columns'], undefined, undefined> = createInsertSchema(tables.gdprConsents)

/**
 * TypeScript type for gdprConsents row (Select)
 */
export type GdprConsentsRow = z.infer<typeof GdprConsentsSelectSchema>

/**
 * TypeScript type for gdprConsents insert
 */
export type GdprConsentsInsert = z.infer<typeof GdprConsentsInsertSchema>

// =============================================================================
// GdprDeletionRequests Schemas
// =============================================================================

/**
 * Zod schema for selecting gdprDeletionRequests rows from database
 * Generated from Drizzle table definition: tables.gdprDeletionRequests
 */
export const GdprDeletionRequestsSelectSchema: BuildSchema<'select', typeof tables.gdprDeletionRequests['_']['columns'], undefined, undefined> = createSelectSchema(tables.gdprDeletionRequests)

/**
 * Zod schema for inserting gdprDeletionRequests rows to database
 * Generated from Drizzle table definition: tables.gdprDeletionRequests
 */
export const GdprDeletionRequestsInsertSchema: BuildSchema<'insert', typeof tables.gdprDeletionRequests['_']['columns'], undefined, undefined> = createInsertSchema(tables.gdprDeletionRequests)

/**
 * TypeScript type for gdprDeletionRequests row (Select)
 */
export type GdprDeletionRequestsRow = z.infer<typeof GdprDeletionRequestsSelectSchema>

/**
 * TypeScript type for gdprDeletionRequests insert
 */
export type GdprDeletionRequestsInsert = z.infer<typeof GdprDeletionRequestsInsertSchema>

// =============================================================================
// GlobalFooter Schemas
// =============================================================================

/**
 * Zod schema for selecting globalFooter rows from database
 * Generated from Drizzle table definition: tables.globalFooter
 */
export const GlobalFooterSelectSchema: BuildSchema<'select', typeof tables.globalFooter['_']['columns'], undefined, undefined> = createSelectSchema(tables.globalFooter)

/**
 * Zod schema for inserting globalFooter rows to database
 * Generated from Drizzle table definition: tables.globalFooter
 */
export const GlobalFooterInsertSchema: BuildSchema<'insert', typeof tables.globalFooter['_']['columns'], undefined, undefined> = createInsertSchema(tables.globalFooter)

/**
 * TypeScript type for globalFooter row (Select)
 */
export type GlobalFooterRow = z.infer<typeof GlobalFooterSelectSchema>

/**
 * TypeScript type for globalFooter insert
 */
export type GlobalFooterInsert = z.infer<typeof GlobalFooterInsertSchema>

// =============================================================================
// GlobalHeader Schemas
// =============================================================================

/**
 * Zod schema for selecting globalHeader rows from database
 * Generated from Drizzle table definition: tables.globalHeader
 */
export const GlobalHeaderSelectSchema: BuildSchema<'select', typeof tables.globalHeader['_']['columns'], undefined, undefined> = createSelectSchema(tables.globalHeader)

/**
 * Zod schema for inserting globalHeader rows to database
 * Generated from Drizzle table definition: tables.globalHeader
 */
export const GlobalHeaderInsertSchema: BuildSchema<'insert', typeof tables.globalHeader['_']['columns'], undefined, undefined> = createInsertSchema(tables.globalHeader)

/**
 * TypeScript type for globalHeader row (Select)
 */
export type GlobalHeaderRow = z.infer<typeof GlobalHeaderSelectSchema>

/**
 * TypeScript type for globalHeader insert
 */
export type GlobalHeaderInsert = z.infer<typeof GlobalHeaderInsertSchema>

// =============================================================================
// GlobalSettings Schemas
// =============================================================================

/**
 * Zod schema for selecting globalSettings rows from database
 * Generated from Drizzle table definition: tables.globalSettings
 */
export const GlobalSettingsSelectSchema: BuildSchema<'select', typeof tables.globalSettings['_']['columns'], undefined, undefined> = createSelectSchema(tables.globalSettings)

/**
 * Zod schema for inserting globalSettings rows to database
 * Generated from Drizzle table definition: tables.globalSettings
 */
export const GlobalSettingsInsertSchema: BuildSchema<'insert', typeof tables.globalSettings['_']['columns'], undefined, undefined> = createInsertSchema(tables.globalSettings)

/**
 * TypeScript type for globalSettings row (Select)
 */
export type GlobalSettingsRow = z.infer<typeof GlobalSettingsSelectSchema>

/**
 * TypeScript type for globalSettings insert
 */
export type GlobalSettingsInsert = z.infer<typeof GlobalSettingsInsertSchema>

// =============================================================================
// IdempotencyKeys Schemas
// =============================================================================

/**
 * Zod schema for selecting idempotencyKeys rows from database
 * Generated from Drizzle table definition: tables.idempotencyKeys
 */
export const IdempotencyKeysSelectSchema: BuildSchema<'select', typeof tables.idempotencyKeys['_']['columns'], undefined, undefined> = createSelectSchema(tables.idempotencyKeys)

/**
 * Zod schema for inserting idempotencyKeys rows to database
 * Generated from Drizzle table definition: tables.idempotencyKeys
 */
export const IdempotencyKeysInsertSchema: BuildSchema<'insert', typeof tables.idempotencyKeys['_']['columns'], undefined, undefined> = createInsertSchema(tables.idempotencyKeys)

/**
 * TypeScript type for idempotencyKeys row (Select)
 */
export type IdempotencyKeysRow = z.infer<typeof IdempotencyKeysSelectSchema>

/**
 * TypeScript type for idempotencyKeys insert
 */
export type IdempotencyKeysInsert = z.infer<typeof IdempotencyKeysInsertSchema>

// =============================================================================
// Info Schemas
// =============================================================================

/**
 * Zod schema for selecting info rows from database
 * Generated from Drizzle table definition: tables.info
 */
export const InfoSelectSchema: BuildSchema<'select', typeof tables.info['_']['columns'], undefined, undefined> = createSelectSchema(tables.info)

/**
 * Zod schema for inserting info rows to database
 * Generated from Drizzle table definition: tables.info
 */
export const InfoInsertSchema: BuildSchema<'insert', typeof tables.info['_']['columns'], undefined, undefined> = createInsertSchema(tables.info)

/**
 * TypeScript type for info row (Select)
 */
export type InfoRow = z.infer<typeof InfoSelectSchema>

/**
 * TypeScript type for info insert
 */
export type InfoInsert = z.infer<typeof InfoInsertSchema>

// =============================================================================
// Jobs Schemas
// =============================================================================

/**
 * Zod schema for selecting jobs rows from database
 * Generated from Drizzle table definition: tables.jobs
 */
export const JobsSelectSchema: BuildSchema<'select', typeof tables.jobs['_']['columns'], undefined, undefined> = createSelectSchema(tables.jobs)

/**
 * Zod schema for inserting jobs rows to database
 * Generated from Drizzle table definition: tables.jobs
 */
export const JobsInsertSchema: BuildSchema<'insert', typeof tables.jobs['_']['columns'], undefined, undefined> = createInsertSchema(tables.jobs)

/**
 * TypeScript type for jobs row (Select)
 */
export type JobsRow = z.infer<typeof JobsSelectSchema>

/**
 * TypeScript type for jobs insert
 */
export type JobsInsert = z.infer<typeof JobsInsertSchema>

// =============================================================================
// KgEdgeEpisodes Schemas
// =============================================================================

/**
 * Zod schema for selecting kgEdgeEpisodes rows from database
 * Generated from Drizzle table definition: tables.kgEdgeEpisodes
 */
export const KgEdgeEpisodesSelectSchema: BuildSchema<'select', typeof tables.kgEdgeEpisodes['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgEdgeEpisodes)

/**
 * Zod schema for inserting kgEdgeEpisodes rows to database
 * Generated from Drizzle table definition: tables.kgEdgeEpisodes
 */
export const KgEdgeEpisodesInsertSchema: BuildSchema<'insert', typeof tables.kgEdgeEpisodes['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgEdgeEpisodes)

/**
 * TypeScript type for kgEdgeEpisodes row (Select)
 */
export type KgEdgeEpisodesRow = z.infer<typeof KgEdgeEpisodesSelectSchema>

/**
 * TypeScript type for kgEdgeEpisodes insert
 */
export type KgEdgeEpisodesInsert = z.infer<typeof KgEdgeEpisodesInsertSchema>

// =============================================================================
// KgEdges Schemas
// =============================================================================

/**
 * Zod schema for selecting kgEdges rows from database
 * Generated from Drizzle table definition: tables.kgEdges
 */
export const KgEdgesSelectSchema: BuildSchema<'select', typeof tables.kgEdges['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgEdges)

/**
 * Zod schema for inserting kgEdges rows to database
 * Generated from Drizzle table definition: tables.kgEdges
 */
export const KgEdgesInsertSchema: BuildSchema<'insert', typeof tables.kgEdges['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgEdges)

/**
 * TypeScript type for kgEdges row (Select)
 */
export type KgEdgesRow = z.infer<typeof KgEdgesSelectSchema>

/**
 * TypeScript type for kgEdges insert
 */
export type KgEdgesInsert = z.infer<typeof KgEdgesInsertSchema>

// =============================================================================
// KgEpisodes Schemas
// =============================================================================

/**
 * Zod schema for selecting kgEpisodes rows from database
 * Generated from Drizzle table definition: tables.kgEpisodes
 */
export const KgEpisodesSelectSchema: BuildSchema<'select', typeof tables.kgEpisodes['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgEpisodes)

/**
 * Zod schema for inserting kgEpisodes rows to database
 * Generated from Drizzle table definition: tables.kgEpisodes
 */
export const KgEpisodesInsertSchema: BuildSchema<'insert', typeof tables.kgEpisodes['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgEpisodes)

/**
 * TypeScript type for kgEpisodes row (Select)
 */
export type KgEpisodesRow = z.infer<typeof KgEpisodesSelectSchema>

/**
 * TypeScript type for kgEpisodes insert
 */
export type KgEpisodesInsert = z.infer<typeof KgEpisodesInsertSchema>

// =============================================================================
// KgNodeAliases Schemas
// =============================================================================

/**
 * Zod schema for selecting kgNodeAliases rows from database
 * Generated from Drizzle table definition: tables.kgNodeAliases
 */
export const KgNodeAliasesSelectSchema: BuildSchema<'select', typeof tables.kgNodeAliases['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgNodeAliases)

/**
 * Zod schema for inserting kgNodeAliases rows to database
 * Generated from Drizzle table definition: tables.kgNodeAliases
 */
export const KgNodeAliasesInsertSchema: BuildSchema<'insert', typeof tables.kgNodeAliases['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgNodeAliases)

/**
 * TypeScript type for kgNodeAliases row (Select)
 */
export type KgNodeAliasesRow = z.infer<typeof KgNodeAliasesSelectSchema>

/**
 * TypeScript type for kgNodeAliases insert
 */
export type KgNodeAliasesInsert = z.infer<typeof KgNodeAliasesInsertSchema>

// =============================================================================
// KgNodes Schemas
// =============================================================================

/**
 * Zod schema for selecting kgNodes rows from database
 * Generated from Drizzle table definition: tables.kgNodes
 */
export const KgNodesSelectSchema: BuildSchema<'select', typeof tables.kgNodes['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgNodes)

/**
 * Zod schema for inserting kgNodes rows to database
 * Generated from Drizzle table definition: tables.kgNodes
 */
export const KgNodesInsertSchema: BuildSchema<'insert', typeof tables.kgNodes['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgNodes)

/**
 * TypeScript type for kgNodes row (Select)
 */
export type KgNodesRow = z.infer<typeof KgNodesSelectSchema>

/**
 * TypeScript type for kgNodes insert
 */
export type KgNodesInsert = z.infer<typeof KgNodesInsertSchema>

// =============================================================================
// KgOutbox Schemas
// =============================================================================

/**
 * Zod schema for selecting kgOutbox rows from database
 * Generated from Drizzle table definition: tables.kgOutbox
 */
export const KgOutboxSelectSchema: BuildSchema<'select', typeof tables.kgOutbox['_']['columns'], undefined, undefined> = createSelectSchema(tables.kgOutbox)

/**
 * Zod schema for inserting kgOutbox rows to database
 * Generated from Drizzle table definition: tables.kgOutbox
 */
export const KgOutboxInsertSchema: BuildSchema<'insert', typeof tables.kgOutbox['_']['columns'], undefined, undefined> = createInsertSchema(tables.kgOutbox)

/**
 * TypeScript type for kgOutbox row (Select)
 */
export type KgOutboxRow = z.infer<typeof KgOutboxSelectSchema>

/**
 * TypeScript type for kgOutbox insert
 */
export type KgOutboxInsert = z.infer<typeof KgOutboxInsertSchema>

// =============================================================================
// KitFulfillments Schemas
// =============================================================================

/**
 * Zod schema for selecting kitFulfillments rows from database
 * Generated from Drizzle table definition: tables.kitFulfillments
 */
export const KitFulfillmentsSelectSchema: BuildSchema<'select', typeof tables.kitFulfillments['_']['columns'], undefined, undefined> = createSelectSchema(tables.kitFulfillments)

/**
 * Zod schema for inserting kitFulfillments rows to database
 * Generated from Drizzle table definition: tables.kitFulfillments
 */
export const KitFulfillmentsInsertSchema: BuildSchema<'insert', typeof tables.kitFulfillments['_']['columns'], undefined, undefined> = createInsertSchema(tables.kitFulfillments)

/**
 * TypeScript type for kitFulfillments row (Select)
 */
export type KitFulfillmentsRow = z.infer<typeof KitFulfillmentsSelectSchema>

/**
 * TypeScript type for kitFulfillments insert
 */
export type KitFulfillmentsInsert = z.infer<typeof KitFulfillmentsInsertSchema>

// =============================================================================
// LicenseJtiRevocations Schemas
// =============================================================================

/**
 * Zod schema for selecting licenseJtiRevocations rows from database
 * Generated from Drizzle table definition: tables.licenseJtiRevocations
 */
export const LicenseJtiRevocationsSelectSchema: BuildSchema<'select', typeof tables.licenseJtiRevocations['_']['columns'], undefined, undefined> = createSelectSchema(tables.licenseJtiRevocations)

/**
 * Zod schema for inserting licenseJtiRevocations rows to database
 * Generated from Drizzle table definition: tables.licenseJtiRevocations
 */
export const LicenseJtiRevocationsInsertSchema: BuildSchema<'insert', typeof tables.licenseJtiRevocations['_']['columns'], undefined, undefined> = createInsertSchema(tables.licenseJtiRevocations)

/**
 * TypeScript type for licenseJtiRevocations row (Select)
 */
export type LicenseJtiRevocationsRow = z.infer<typeof LicenseJtiRevocationsSelectSchema>

/**
 * TypeScript type for licenseJtiRevocations insert
 */
export type LicenseJtiRevocationsInsert = z.infer<typeof LicenseJtiRevocationsInsertSchema>

// =============================================================================
// LicenseOperations Schemas
// =============================================================================

/**
 * Zod schema for selecting licenseOperations rows from database
 * Generated from Drizzle table definition: tables.licenseOperations
 */
export const LicenseOperationsSelectSchema: BuildSchema<'select', typeof tables.licenseOperations['_']['columns'], undefined, undefined> = createSelectSchema(tables.licenseOperations)

/**
 * Zod schema for inserting licenseOperations rows to database
 * Generated from Drizzle table definition: tables.licenseOperations
 */
export const LicenseOperationsInsertSchema: BuildSchema<'insert', typeof tables.licenseOperations['_']['columns'], undefined, undefined> = createInsertSchema(tables.licenseOperations)

/**
 * TypeScript type for licenseOperations row (Select)
 */
export type LicenseOperationsRow = z.infer<typeof LicenseOperationsSelectSchema>

/**
 * TypeScript type for licenseOperations insert
 */
export type LicenseOperationsInsert = z.infer<typeof LicenseOperationsInsertSchema>

// =============================================================================
// Licenses Schemas
// =============================================================================

/**
 * Zod schema for selecting licenses rows from database
 * Generated from Drizzle table definition: tables.licenses
 */
export const LicensesSelectSchema: BuildSchema<'select', typeof tables.licenses['_']['columns'], undefined, undefined> = createSelectSchema(tables.licenses)

/**
 * Zod schema for inserting licenses rows to database
 * Generated from Drizzle table definition: tables.licenses
 */
export const LicensesInsertSchema: BuildSchema<'insert', typeof tables.licenses['_']['columns'], undefined, undefined> = createInsertSchema(tables.licenses)

/**
 * TypeScript type for licenses row (Select)
 */
export type LicensesRow = z.infer<typeof LicensesSelectSchema>

/**
 * TypeScript type for licenses insert
 */
export type LicensesInsert = z.infer<typeof LicensesInsertSchema>

// =============================================================================
// LifecycleEmailsSent Schemas
// =============================================================================

/**
 * Zod schema for selecting lifecycleEmailsSent rows from database
 * Generated from Drizzle table definition: tables.lifecycleEmailsSent
 */
export const LifecycleEmailsSentSelectSchema: BuildSchema<'select', typeof tables.lifecycleEmailsSent['_']['columns'], undefined, undefined> = createSelectSchema(tables.lifecycleEmailsSent)

/**
 * Zod schema for inserting lifecycleEmailsSent rows to database
 * Generated from Drizzle table definition: tables.lifecycleEmailsSent
 */
export const LifecycleEmailsSentInsertSchema: BuildSchema<'insert', typeof tables.lifecycleEmailsSent['_']['columns'], undefined, undefined> = createInsertSchema(tables.lifecycleEmailsSent)

/**
 * TypeScript type for lifecycleEmailsSent row (Select)
 */
export type LifecycleEmailsSentRow = z.infer<typeof LifecycleEmailsSentSelectSchema>

/**
 * TypeScript type for lifecycleEmailsSent insert
 */
export type LifecycleEmailsSentInsert = z.infer<typeof LifecycleEmailsSentInsertSchema>

// =============================================================================
// MagicLinks Schemas
// =============================================================================

/**
 * Zod schema for selecting magicLinks rows from database
 * Generated from Drizzle table definition: tables.magicLinks
 */
export const MagicLinksSelectSchema: BuildSchema<'select', typeof tables.magicLinks['_']['columns'], undefined, undefined> = createSelectSchema(tables.magicLinks)

/**
 * Zod schema for inserting magicLinks rows to database
 * Generated from Drizzle table definition: tables.magicLinks
 */
export const MagicLinksInsertSchema: BuildSchema<'insert', typeof tables.magicLinks['_']['columns'], undefined, undefined> = createInsertSchema(tables.magicLinks)

/**
 * TypeScript type for magicLinks row (Select)
 */
export type MagicLinksRow = z.infer<typeof MagicLinksSelectSchema>

/**
 * TypeScript type for magicLinks insert
 */
export type MagicLinksInsert = z.infer<typeof MagicLinksInsertSchema>

// =============================================================================
// MarginSnapshots Schemas
// =============================================================================

/**
 * Zod schema for selecting marginSnapshots rows from database
 * Generated from Drizzle table definition: tables.marginSnapshots
 */
export const MarginSnapshotsSelectSchema: BuildSchema<'select', typeof tables.marginSnapshots['_']['columns'], undefined, undefined> = createSelectSchema(tables.marginSnapshots)

/**
 * Zod schema for inserting marginSnapshots rows to database
 * Generated from Drizzle table definition: tables.marginSnapshots
 */
export const MarginSnapshotsInsertSchema: BuildSchema<'insert', typeof tables.marginSnapshots['_']['columns'], undefined, undefined> = createInsertSchema(tables.marginSnapshots)

/**
 * TypeScript type for marginSnapshots row (Select)
 */
export type MarginSnapshotsRow = z.infer<typeof MarginSnapshotsSelectSchema>

/**
 * TypeScript type for marginSnapshots insert
 */
export type MarginSnapshotsInsert = z.infer<typeof MarginSnapshotsInsertSchema>

// =============================================================================
// MarketplaceAgents Schemas
// =============================================================================

/**
 * Zod schema for selecting marketplaceAgents rows from database
 * Generated from Drizzle table definition: tables.marketplaceAgents
 */
export const MarketplaceAgentsSelectSchema: BuildSchema<'select', typeof tables.marketplaceAgents['_']['columns'], undefined, undefined> = createSelectSchema(tables.marketplaceAgents)

/**
 * Zod schema for inserting marketplaceAgents rows to database
 * Generated from Drizzle table definition: tables.marketplaceAgents
 */
export const MarketplaceAgentsInsertSchema: BuildSchema<'insert', typeof tables.marketplaceAgents['_']['columns'], undefined, undefined> = createInsertSchema(tables.marketplaceAgents)

/**
 * TypeScript type for marketplaceAgents row (Select)
 */
export type MarketplaceAgentsRow = z.infer<typeof MarketplaceAgentsSelectSchema>

/**
 * TypeScript type for marketplaceAgents insert
 */
export type MarketplaceAgentsInsert = z.infer<typeof MarketplaceAgentsInsertSchema>

// =============================================================================
// MarketplaceServers Schemas
// =============================================================================

/**
 * Zod schema for selecting marketplaceServers rows from database
 * Generated from Drizzle table definition: tables.marketplaceServers
 */
export const MarketplaceServersSelectSchema: BuildSchema<'select', typeof tables.marketplaceServers['_']['columns'], undefined, undefined> = createSelectSchema(tables.marketplaceServers)

/**
 * Zod schema for inserting marketplaceServers rows to database
 * Generated from Drizzle table definition: tables.marketplaceServers
 */
export const MarketplaceServersInsertSchema: BuildSchema<'insert', typeof tables.marketplaceServers['_']['columns'], undefined, undefined> = createInsertSchema(tables.marketplaceServers)

/**
 * TypeScript type for marketplaceServers row (Select)
 */
export type MarketplaceServersRow = z.infer<typeof MarketplaceServersSelectSchema>

/**
 * TypeScript type for marketplaceServers insert
 */
export type MarketplaceServersInsert = z.infer<typeof MarketplaceServersInsertSchema>

// =============================================================================
// MarketplaceTransactions Schemas
// =============================================================================

/**
 * Zod schema for selecting marketplaceTransactions rows from database
 * Generated from Drizzle table definition: tables.marketplaceTransactions
 */
export const MarketplaceTransactionsSelectSchema: BuildSchema<'select', typeof tables.marketplaceTransactions['_']['columns'], undefined, undefined> = createSelectSchema(tables.marketplaceTransactions)

/**
 * Zod schema for inserting marketplaceTransactions rows to database
 * Generated from Drizzle table definition: tables.marketplaceTransactions
 */
export const MarketplaceTransactionsInsertSchema: BuildSchema<'insert', typeof tables.marketplaceTransactions['_']['columns'], undefined, undefined> = createInsertSchema(tables.marketplaceTransactions)

/**
 * TypeScript type for marketplaceTransactions row (Select)
 */
export type MarketplaceTransactionsRow = z.infer<typeof MarketplaceTransactionsSelectSchema>

/**
 * TypeScript type for marketplaceTransactions insert
 */
export type MarketplaceTransactionsInsert = z.infer<typeof MarketplaceTransactionsInsertSchema>

// =============================================================================
// McpApprovalSettings Schemas
// =============================================================================

/**
 * Zod schema for selecting mcpApprovalSettings rows from database
 * Generated from Drizzle table definition: tables.mcpApprovalSettings
 */
export const McpApprovalSettingsSelectSchema: BuildSchema<'select', typeof tables.mcpApprovalSettings['_']['columns'], undefined, undefined> = createSelectSchema(tables.mcpApprovalSettings)

/**
 * Zod schema for inserting mcpApprovalSettings rows to database
 * Generated from Drizzle table definition: tables.mcpApprovalSettings
 */
export const McpApprovalSettingsInsertSchema: BuildSchema<'insert', typeof tables.mcpApprovalSettings['_']['columns'], undefined, undefined> = createInsertSchema(tables.mcpApprovalSettings)

/**
 * TypeScript type for mcpApprovalSettings row (Select)
 */
export type McpApprovalSettingsRow = z.infer<typeof McpApprovalSettingsSelectSchema>

/**
 * TypeScript type for mcpApprovalSettings insert
 */
export type McpApprovalSettingsInsert = z.infer<typeof McpApprovalSettingsInsertSchema>

// =============================================================================
// McpDocumentOperations Schemas
// =============================================================================

/**
 * Zod schema for selecting mcpDocumentOperations rows from database
 * Generated from Drizzle table definition: tables.mcpDocumentOperations
 */
export const McpDocumentOperationsSelectSchema: BuildSchema<'select', typeof tables.mcpDocumentOperations['_']['columns'], undefined, undefined> = createSelectSchema(tables.mcpDocumentOperations)

/**
 * Zod schema for inserting mcpDocumentOperations rows to database
 * Generated from Drizzle table definition: tables.mcpDocumentOperations
 */
export const McpDocumentOperationsInsertSchema: BuildSchema<'insert', typeof tables.mcpDocumentOperations['_']['columns'], undefined, undefined> = createInsertSchema(tables.mcpDocumentOperations)

/**
 * TypeScript type for mcpDocumentOperations row (Select)
 */
export type McpDocumentOperationsRow = z.infer<typeof McpDocumentOperationsSelectSchema>

/**
 * TypeScript type for mcpDocumentOperations insert
 */
export type McpDocumentOperationsInsert = z.infer<typeof McpDocumentOperationsInsertSchema>

// =============================================================================
// McpToolApprovals Schemas
// =============================================================================

/**
 * Zod schema for selecting mcpToolApprovals rows from database
 * Generated from Drizzle table definition: tables.mcpToolApprovals
 */
export const McpToolApprovalsSelectSchema: BuildSchema<'select', typeof tables.mcpToolApprovals['_']['columns'], undefined, undefined> = createSelectSchema(tables.mcpToolApprovals)

/**
 * Zod schema for inserting mcpToolApprovals rows to database
 * Generated from Drizzle table definition: tables.mcpToolApprovals
 */
export const McpToolApprovalsInsertSchema: BuildSchema<'insert', typeof tables.mcpToolApprovals['_']['columns'], undefined, undefined> = createInsertSchema(tables.mcpToolApprovals)

/**
 * TypeScript type for mcpToolApprovals row (Select)
 */
export type McpToolApprovalsRow = z.infer<typeof McpToolApprovalsSelectSchema>

/**
 * TypeScript type for mcpToolApprovals insert
 */
export type McpToolApprovalsInsert = z.infer<typeof McpToolApprovalsInsertSchema>

// =============================================================================
// McpToolTrustRules Schemas
// =============================================================================

/**
 * Zod schema for selecting mcpToolTrustRules rows from database
 * Generated from Drizzle table definition: tables.mcpToolTrustRules
 */
export const McpToolTrustRulesSelectSchema: BuildSchema<'select', typeof tables.mcpToolTrustRules['_']['columns'], undefined, undefined> = createSelectSchema(tables.mcpToolTrustRules)

/**
 * Zod schema for inserting mcpToolTrustRules rows to database
 * Generated from Drizzle table definition: tables.mcpToolTrustRules
 */
export const McpToolTrustRulesInsertSchema: BuildSchema<'insert', typeof tables.mcpToolTrustRules['_']['columns'], undefined, undefined> = createInsertSchema(tables.mcpToolTrustRules)

/**
 * TypeScript type for mcpToolTrustRules row (Select)
 */
export type McpToolTrustRulesRow = z.infer<typeof McpToolTrustRulesSelectSchema>

/**
 * TypeScript type for mcpToolTrustRules insert
 */
export type McpToolTrustRulesInsert = z.infer<typeof McpToolTrustRulesInsertSchema>

// =============================================================================
// Media Schemas
// =============================================================================

/**
 * Zod schema for selecting media rows from database
 * Generated from Drizzle table definition: tables.media
 */
export const MediaSelectSchema: BuildSchema<'select', typeof tables.media['_']['columns'], undefined, undefined> = createSelectSchema(tables.media)

/**
 * Zod schema for inserting media rows to database
 * Generated from Drizzle table definition: tables.media
 */
export const MediaInsertSchema: BuildSchema<'insert', typeof tables.media['_']['columns'], undefined, undefined> = createInsertSchema(tables.media)

/**
 * TypeScript type for media row (Select)
 */
export type MediaRow = z.infer<typeof MediaSelectSchema>

/**
 * TypeScript type for media insert
 */
export type MediaInsert = z.infer<typeof MediaInsertSchema>

// =============================================================================
// Messages Schemas
// =============================================================================

/**
 * Zod schema for selecting messages rows from database
 * Generated from Drizzle table definition: tables.messages
 */
export const MessagesSelectSchema: BuildSchema<'select', typeof tables.messages['_']['columns'], undefined, undefined> = createSelectSchema(tables.messages)

/**
 * Zod schema for inserting messages rows to database
 * Generated from Drizzle table definition: tables.messages
 */
export const MessagesInsertSchema: BuildSchema<'insert', typeof tables.messages['_']['columns'], undefined, undefined> = createInsertSchema(tables.messages)

/**
 * TypeScript type for messages row (Select)
 */
export type MessagesRow = z.infer<typeof MessagesSelectSchema>

/**
 * TypeScript type for messages insert
 */
export type MessagesInsert = z.infer<typeof MessagesInsertSchema>

// =============================================================================
// NodeIdMappings Schemas
// =============================================================================

/**
 * Zod schema for selecting nodeIdMappings rows from database
 * Generated from Drizzle table definition: tables.nodeIdMappings
 */
export const NodeIdMappingsSelectSchema: BuildSchema<'select', typeof tables.nodeIdMappings['_']['columns'], undefined, undefined> = createSelectSchema(tables.nodeIdMappings)

/**
 * Zod schema for inserting nodeIdMappings rows to database
 * Generated from Drizzle table definition: tables.nodeIdMappings
 */
export const NodeIdMappingsInsertSchema: BuildSchema<'insert', typeof tables.nodeIdMappings['_']['columns'], undefined, undefined> = createInsertSchema(tables.nodeIdMappings)

/**
 * TypeScript type for nodeIdMappings row (Select)
 */
export type NodeIdMappingsRow = z.infer<typeof NodeIdMappingsSelectSchema>

/**
 * TypeScript type for nodeIdMappings insert
 */
export type NodeIdMappingsInsert = z.infer<typeof NodeIdMappingsInsertSchema>

// =============================================================================
// NudgeDismissals Schemas
// =============================================================================

/**
 * Zod schema for selecting nudgeDismissals rows from database
 * Generated from Drizzle table definition: tables.nudgeDismissals
 */
export const NudgeDismissalsSelectSchema: BuildSchema<'select', typeof tables.nudgeDismissals['_']['columns'], undefined, undefined> = createSelectSchema(tables.nudgeDismissals)

/**
 * Zod schema for inserting nudgeDismissals rows to database
 * Generated from Drizzle table definition: tables.nudgeDismissals
 */
export const NudgeDismissalsInsertSchema: BuildSchema<'insert', typeof tables.nudgeDismissals['_']['columns'], undefined, undefined> = createInsertSchema(tables.nudgeDismissals)

/**
 * TypeScript type for nudgeDismissals row (Select)
 */
export type NudgeDismissalsRow = z.infer<typeof NudgeDismissalsSelectSchema>

/**
 * TypeScript type for nudgeDismissals insert
 */
export type NudgeDismissalsInsert = z.infer<typeof NudgeDismissalsInsertSchema>

// =============================================================================
// OauthAccounts Schemas
// =============================================================================

/**
 * Zod schema for selecting oauthAccounts rows from database
 * Generated from Drizzle table definition: tables.oauthAccounts
 */
export const OauthAccountsSelectSchema: BuildSchema<'select', typeof tables.oauthAccounts['_']['columns'], undefined, undefined> = createSelectSchema(tables.oauthAccounts)

/**
 * Zod schema for inserting oauthAccounts rows to database
 * Generated from Drizzle table definition: tables.oauthAccounts
 */
export const OauthAccountsInsertSchema: BuildSchema<'insert', typeof tables.oauthAccounts['_']['columns'], undefined, undefined> = createInsertSchema(tables.oauthAccounts)

/**
 * TypeScript type for oauthAccounts row (Select)
 */
export type OauthAccountsRow = z.infer<typeof OauthAccountsSelectSchema>

/**
 * TypeScript type for oauthAccounts insert
 */
export type OauthAccountsInsert = z.infer<typeof OauthAccountsInsertSchema>

// =============================================================================
// Orders Schemas
// =============================================================================

/**
 * Zod schema for selecting orders rows from database
 * Generated from Drizzle table definition: tables.orders
 */
export const OrdersSelectSchema: BuildSchema<'select', typeof tables.orders['_']['columns'], undefined, undefined> = createSelectSchema(tables.orders)

/**
 * Zod schema for inserting orders rows to database
 * Generated from Drizzle table definition: tables.orders
 */
export const OrdersInsertSchema: BuildSchema<'insert', typeof tables.orders['_']['columns'], undefined, undefined> = createInsertSchema(tables.orders)

/**
 * TypeScript type for orders row (Select)
 */
export type OrdersRow = z.infer<typeof OrdersSelectSchema>

/**
 * TypeScript type for orders insert
 */
export type OrdersInsert = z.infer<typeof OrdersInsertSchema>

// =============================================================================
// PageRevisions Schemas
// =============================================================================

/**
 * Zod schema for selecting pageRevisions rows from database
 * Generated from Drizzle table definition: tables.pageRevisions
 */
export const PageRevisionsSelectSchema: BuildSchema<'select', typeof tables.pageRevisions['_']['columns'], undefined, undefined> = createSelectSchema(tables.pageRevisions)

/**
 * Zod schema for inserting pageRevisions rows to database
 * Generated from Drizzle table definition: tables.pageRevisions
 */
export const PageRevisionsInsertSchema: BuildSchema<'insert', typeof tables.pageRevisions['_']['columns'], undefined, undefined> = createInsertSchema(tables.pageRevisions)

/**
 * TypeScript type for pageRevisions row (Select)
 */
export type PageRevisionsRow = z.infer<typeof PageRevisionsSelectSchema>

/**
 * TypeScript type for pageRevisions insert
 */
export type PageRevisionsInsert = z.infer<typeof PageRevisionsInsertSchema>

// =============================================================================
// Pages Schemas
// =============================================================================

/**
 * Zod schema for selecting pages rows from database
 * Generated from Drizzle table definition: tables.pages
 */
export const PagesSelectSchema: BuildSchema<'select', typeof tables.pages['_']['columns'], undefined, undefined> = createSelectSchema(tables.pages)

/**
 * Zod schema for inserting pages rows to database
 * Generated from Drizzle table definition: tables.pages
 */
export const PagesInsertSchema: BuildSchema<'insert', typeof tables.pages['_']['columns'], undefined, undefined> = createInsertSchema(tables.pages)

/**
 * TypeScript type for pages row (Select)
 */
export type PagesRow = z.infer<typeof PagesSelectSchema>

/**
 * TypeScript type for pages insert
 */
export type PagesInsert = z.infer<typeof PagesInsertSchema>

// =============================================================================
// Passkeys Schemas
// =============================================================================

/**
 * Zod schema for selecting passkeys rows from database
 * Generated from Drizzle table definition: tables.passkeys
 */
export const PasskeysSelectSchema: BuildSchema<'select', typeof tables.passkeys['_']['columns'], undefined, undefined> = createSelectSchema(tables.passkeys)

/**
 * Zod schema for inserting passkeys rows to database
 * Generated from Drizzle table definition: tables.passkeys
 */
export const PasskeysInsertSchema: BuildSchema<'insert', typeof tables.passkeys['_']['columns'], undefined, undefined> = createInsertSchema(tables.passkeys)

/**
 * TypeScript type for passkeys row (Select)
 */
export type PasskeysRow = z.infer<typeof PasskeysSelectSchema>

/**
 * TypeScript type for passkeys insert
 */
export type PasskeysInsert = z.infer<typeof PasskeysInsertSchema>

// =============================================================================
// PasswordResetTokens Schemas
// =============================================================================

/**
 * Zod schema for selecting passwordResetTokens rows from database
 * Generated from Drizzle table definition: tables.passwordResetTokens
 */
export const PasswordResetTokensSelectSchema: BuildSchema<'select', typeof tables.passwordResetTokens['_']['columns'], undefined, undefined> = createSelectSchema(tables.passwordResetTokens)

/**
 * Zod schema for inserting passwordResetTokens rows to database
 * Generated from Drizzle table definition: tables.passwordResetTokens
 */
export const PasswordResetTokensInsertSchema: BuildSchema<'insert', typeof tables.passwordResetTokens['_']['columns'], undefined, undefined> = createInsertSchema(tables.passwordResetTokens)

/**
 * TypeScript type for passwordResetTokens row (Select)
 */
export type PasswordResetTokensRow = z.infer<typeof PasswordResetTokensSelectSchema>

/**
 * TypeScript type for passwordResetTokens insert
 */
export type PasswordResetTokensInsert = z.infer<typeof PasswordResetTokensInsertSchema>

// =============================================================================
// PaymentAttempts Schemas
// =============================================================================

/**
 * Zod schema for selecting paymentAttempts rows from database
 * Generated from Drizzle table definition: tables.paymentAttempts
 */
export const PaymentAttemptsSelectSchema: BuildSchema<'select', typeof tables.paymentAttempts['_']['columns'], undefined, undefined> = createSelectSchema(tables.paymentAttempts)

/**
 * Zod schema for inserting paymentAttempts rows to database
 * Generated from Drizzle table definition: tables.paymentAttempts
 */
export const PaymentAttemptsInsertSchema: BuildSchema<'insert', typeof tables.paymentAttempts['_']['columns'], undefined, undefined> = createInsertSchema(tables.paymentAttempts)

/**
 * TypeScript type for paymentAttempts row (Select)
 */
export type PaymentAttemptsRow = z.infer<typeof PaymentAttemptsSelectSchema>

/**
 * TypeScript type for paymentAttempts insert
 */
export type PaymentAttemptsInsert = z.infer<typeof PaymentAttemptsInsertSchema>

// =============================================================================
// Posts Schemas
// =============================================================================

/**
 * Zod schema for selecting posts rows from database
 * Generated from Drizzle table definition: tables.posts
 */
export const PostsSelectSchema: BuildSchema<'select', typeof tables.posts['_']['columns'], undefined, undefined> = createSelectSchema(tables.posts)

/**
 * Zod schema for inserting posts rows to database
 * Generated from Drizzle table definition: tables.posts
 */
export const PostsInsertSchema: BuildSchema<'insert', typeof tables.posts['_']['columns'], undefined, undefined> = createInsertSchema(tables.posts)

/**
 * TypeScript type for posts row (Select)
 */
export type PostsRow = z.infer<typeof PostsSelectSchema>

/**
 * TypeScript type for posts insert
 */
export type PostsInsert = z.infer<typeof PostsInsertSchema>

// =============================================================================
// Prices Schemas
// =============================================================================

/**
 * Zod schema for selecting prices rows from database
 * Generated from Drizzle table definition: tables.prices
 */
export const PricesSelectSchema: BuildSchema<'select', typeof tables.prices['_']['columns'], undefined, undefined> = createSelectSchema(tables.prices)

/**
 * Zod schema for inserting prices rows to database
 * Generated from Drizzle table definition: tables.prices
 */
export const PricesInsertSchema: BuildSchema<'insert', typeof tables.prices['_']['columns'], undefined, undefined> = createInsertSchema(tables.prices)

/**
 * TypeScript type for prices row (Select)
 */
export type PricesRow = z.infer<typeof PricesSelectSchema>

/**
 * TypeScript type for prices insert
 */
export type PricesInsert = z.infer<typeof PricesInsertSchema>

// =============================================================================
// ProcessedWebhookEvents Schemas
// =============================================================================

/**
 * Zod schema for selecting processedWebhookEvents rows from database
 * Generated from Drizzle table definition: tables.processedWebhookEvents
 */
export const ProcessedWebhookEventsSelectSchema: BuildSchema<'select', typeof tables.processedWebhookEvents['_']['columns'], undefined, undefined> = createSelectSchema(tables.processedWebhookEvents)

/**
 * Zod schema for inserting processedWebhookEvents rows to database
 * Generated from Drizzle table definition: tables.processedWebhookEvents
 */
export const ProcessedWebhookEventsInsertSchema: BuildSchema<'insert', typeof tables.processedWebhookEvents['_']['columns'], undefined, undefined> = createInsertSchema(tables.processedWebhookEvents)

/**
 * TypeScript type for processedWebhookEvents row (Select)
 */
export type ProcessedWebhookEventsRow = z.infer<typeof ProcessedWebhookEventsSelectSchema>

/**
 * TypeScript type for processedWebhookEvents insert
 */
export type ProcessedWebhookEventsInsert = z.infer<typeof ProcessedWebhookEventsInsertSchema>

// =============================================================================
// Products Schemas
// =============================================================================

/**
 * Zod schema for selecting products rows from database
 * Generated from Drizzle table definition: tables.products
 */
export const ProductsSelectSchema: BuildSchema<'select', typeof tables.products['_']['columns'], undefined, undefined> = createSelectSchema(tables.products)

/**
 * Zod schema for inserting products rows to database
 * Generated from Drizzle table definition: tables.products
 */
export const ProductsInsertSchema: BuildSchema<'insert', typeof tables.products['_']['columns'], undefined, undefined> = createInsertSchema(tables.products)

/**
 * TypeScript type for products row (Select)
 */
export type ProductsRow = z.infer<typeof ProductsSelectSchema>

/**
 * TypeScript type for products insert
 */
export type ProductsInsert = z.infer<typeof ProductsInsertSchema>

// =============================================================================
// PublisherEarnings Schemas
// =============================================================================

/**
 * Zod schema for selecting publisherEarnings rows from database
 * Generated from Drizzle table definition: tables.publisherEarnings
 */
export const PublisherEarningsSelectSchema: BuildSchema<'select', typeof tables.publisherEarnings['_']['columns'], undefined, undefined> = createSelectSchema(tables.publisherEarnings)

/**
 * Zod schema for inserting publisherEarnings rows to database
 * Generated from Drizzle table definition: tables.publisherEarnings
 */
export const PublisherEarningsInsertSchema: BuildSchema<'insert', typeof tables.publisherEarnings['_']['columns'], undefined, undefined> = createInsertSchema(tables.publisherEarnings)

/**
 * TypeScript type for publisherEarnings row (Select)
 */
export type PublisherEarningsRow = z.infer<typeof PublisherEarningsSelectSchema>

/**
 * TypeScript type for publisherEarnings insert
 */
export type PublisherEarningsInsert = z.infer<typeof PublisherEarningsInsertSchema>

// =============================================================================
// PublisherPayouts Schemas
// =============================================================================

/**
 * Zod schema for selecting publisherPayouts rows from database
 * Generated from Drizzle table definition: tables.publisherPayouts
 */
export const PublisherPayoutsSelectSchema: BuildSchema<'select', typeof tables.publisherPayouts['_']['columns'], undefined, undefined> = createSelectSchema(tables.publisherPayouts)

/**
 * Zod schema for inserting publisherPayouts rows to database
 * Generated from Drizzle table definition: tables.publisherPayouts
 */
export const PublisherPayoutsInsertSchema: BuildSchema<'insert', typeof tables.publisherPayouts['_']['columns'], undefined, undefined> = createInsertSchema(tables.publisherPayouts)

/**
 * TypeScript type for publisherPayouts row (Select)
 */
export type PublisherPayoutsRow = z.infer<typeof PublisherPayoutsSelectSchema>

/**
 * TypeScript type for publisherPayouts insert
 */
export type PublisherPayoutsInsert = z.infer<typeof PublisherPayoutsInsertSchema>

// =============================================================================
// RagChunks Schemas
// =============================================================================

/**
 * Zod schema for selecting ragChunks rows from database
 * Generated from Drizzle table definition: tables.ragChunks
 */
export const RagChunksSelectSchema: BuildSchema<'select', typeof tables.ragChunks['_']['columns'], undefined, undefined> = createSelectSchema(tables.ragChunks)

/**
 * Zod schema for inserting ragChunks rows to database
 * Generated from Drizzle table definition: tables.ragChunks
 */
export const RagChunksInsertSchema: BuildSchema<'insert', typeof tables.ragChunks['_']['columns'], undefined, undefined> = createInsertSchema(tables.ragChunks)

/**
 * TypeScript type for ragChunks row (Select)
 */
export type RagChunksRow = z.infer<typeof RagChunksSelectSchema>

/**
 * TypeScript type for ragChunks insert
 */
export type RagChunksInsert = z.infer<typeof RagChunksInsertSchema>

// =============================================================================
// RagDocuments Schemas
// =============================================================================

/**
 * Zod schema for selecting ragDocuments rows from database
 * Generated from Drizzle table definition: tables.ragDocuments
 */
export const RagDocumentsSelectSchema: BuildSchema<'select', typeof tables.ragDocuments['_']['columns'], undefined, undefined> = createSelectSchema(tables.ragDocuments)

/**
 * Zod schema for inserting ragDocuments rows to database
 * Generated from Drizzle table definition: tables.ragDocuments
 */
export const RagDocumentsInsertSchema: BuildSchema<'insert', typeof tables.ragDocuments['_']['columns'], undefined, undefined> = createInsertSchema(tables.ragDocuments)

/**
 * TypeScript type for ragDocuments row (Select)
 */
export type RagDocumentsRow = z.infer<typeof RagDocumentsSelectSchema>

/**
 * TypeScript type for ragDocuments insert
 */
export type RagDocumentsInsert = z.infer<typeof RagDocumentsInsertSchema>

// =============================================================================
// RagWorkspaces Schemas
// =============================================================================

/**
 * Zod schema for selecting ragWorkspaces rows from database
 * Generated from Drizzle table definition: tables.ragWorkspaces
 */
export const RagWorkspacesSelectSchema: BuildSchema<'select', typeof tables.ragWorkspaces['_']['columns'], undefined, undefined> = createSelectSchema(tables.ragWorkspaces)

/**
 * Zod schema for inserting ragWorkspaces rows to database
 * Generated from Drizzle table definition: tables.ragWorkspaces
 */
export const RagWorkspacesInsertSchema: BuildSchema<'insert', typeof tables.ragWorkspaces['_']['columns'], undefined, undefined> = createInsertSchema(tables.ragWorkspaces)

/**
 * TypeScript type for ragWorkspaces row (Select)
 */
export type RagWorkspacesRow = z.infer<typeof RagWorkspacesSelectSchema>

/**
 * TypeScript type for ragWorkspaces insert
 */
export type RagWorkspacesInsert = z.infer<typeof RagWorkspacesInsertSchema>

// =============================================================================
// RateLimits Schemas
// =============================================================================

/**
 * Zod schema for selecting rateLimits rows from database
 * Generated from Drizzle table definition: tables.rateLimits
 */
export const RateLimitsSelectSchema: BuildSchema<'select', typeof tables.rateLimits['_']['columns'], undefined, undefined> = createSelectSchema(tables.rateLimits)

/**
 * Zod schema for inserting rateLimits rows to database
 * Generated from Drizzle table definition: tables.rateLimits
 */
export const RateLimitsInsertSchema: BuildSchema<'insert', typeof tables.rateLimits['_']['columns'], undefined, undefined> = createInsertSchema(tables.rateLimits)

/**
 * TypeScript type for rateLimits row (Select)
 */
export type RateLimitsRow = z.infer<typeof RateLimitsSelectSchema>

/**
 * TypeScript type for rateLimits insert
 */
export type RateLimitsInsert = z.infer<typeof RateLimitsInsertSchema>

// =============================================================================
// RegisteredAgents Schemas
// =============================================================================

/**
 * Zod schema for selecting registeredAgents rows from database
 * Generated from Drizzle table definition: tables.registeredAgents
 */
export const RegisteredAgentsSelectSchema: BuildSchema<'select', typeof tables.registeredAgents['_']['columns'], undefined, undefined> = createSelectSchema(tables.registeredAgents)

/**
 * Zod schema for inserting registeredAgents rows to database
 * Generated from Drizzle table definition: tables.registeredAgents
 */
export const RegisteredAgentsInsertSchema: BuildSchema<'insert', typeof tables.registeredAgents['_']['columns'], undefined, undefined> = createInsertSchema(tables.registeredAgents)

/**
 * TypeScript type for registeredAgents row (Select)
 */
export type RegisteredAgentsRow = z.infer<typeof RegisteredAgentsSelectSchema>

/**
 * TypeScript type for registeredAgents insert
 */
export type RegisteredAgentsInsert = z.infer<typeof RegisteredAgentsInsertSchema>

// =============================================================================
// RevmarketDisputes Schemas
// =============================================================================

/**
 * Zod schema for selecting revmarketDisputes rows from database
 * Generated from Drizzle table definition: tables.revmarketDisputes
 */
export const RevmarketDisputesSelectSchema: BuildSchema<'select', typeof tables.revmarketDisputes['_']['columns'], undefined, undefined> = createSelectSchema(tables.revmarketDisputes)

/**
 * Zod schema for inserting revmarketDisputes rows to database
 * Generated from Drizzle table definition: tables.revmarketDisputes
 */
export const RevmarketDisputesInsertSchema: BuildSchema<'insert', typeof tables.revmarketDisputes['_']['columns'], undefined, undefined> = createInsertSchema(tables.revmarketDisputes)

/**
 * TypeScript type for revmarketDisputes row (Select)
 */
export type RevmarketDisputesRow = z.infer<typeof RevmarketDisputesSelectSchema>

/**
 * TypeScript type for revmarketDisputes insert
 */
export type RevmarketDisputesInsert = z.infer<typeof RevmarketDisputesInsertSchema>

// =============================================================================
// RevmarketRefunds Schemas
// =============================================================================

/**
 * Zod schema for selecting revmarketRefunds rows from database
 * Generated from Drizzle table definition: tables.revmarketRefunds
 */
export const RevmarketRefundsSelectSchema: BuildSchema<'select', typeof tables.revmarketRefunds['_']['columns'], undefined, undefined> = createSelectSchema(tables.revmarketRefunds)

/**
 * Zod schema for inserting revmarketRefunds rows to database
 * Generated from Drizzle table definition: tables.revmarketRefunds
 */
export const RevmarketRefundsInsertSchema: BuildSchema<'insert', typeof tables.revmarketRefunds['_']['columns'], undefined, undefined> = createInsertSchema(tables.revmarketRefunds)

/**
 * TypeScript type for revmarketRefunds row (Select)
 */
export type RevmarketRefundsRow = z.infer<typeof RevmarketRefundsSelectSchema>

/**
 * TypeScript type for revmarketRefunds insert
 */
export type RevmarketRefundsInsert = z.infer<typeof RevmarketRefundsInsertSchema>

// =============================================================================
// Sessions Schemas
// =============================================================================

/**
 * Zod schema for selecting sessions rows from database
 * Generated from Drizzle table definition: tables.sessions
 */
export const SessionsSelectSchema: BuildSchema<'select', typeof tables.sessions['_']['columns'], undefined, undefined> = createSelectSchema(tables.sessions)

/**
 * Zod schema for inserting sessions rows to database
 * Generated from Drizzle table definition: tables.sessions
 */
export const SessionsInsertSchema: BuildSchema<'insert', typeof tables.sessions['_']['columns'], undefined, undefined> = createInsertSchema(tables.sessions)

/**
 * TypeScript type for sessions row (Select)
 */
export type SessionsRow = z.infer<typeof SessionsSelectSchema>

/**
 * TypeScript type for sessions insert
 */
export type SessionsInsert = z.infer<typeof SessionsInsertSchema>

// =============================================================================
// SharedFacts Schemas
// =============================================================================

/**
 * Zod schema for selecting sharedFacts rows from database
 * Generated from Drizzle table definition: tables.sharedFacts
 */
export const SharedFactsSelectSchema: BuildSchema<'select', typeof tables.sharedFacts['_']['columns'], undefined, undefined> = createSelectSchema(tables.sharedFacts)

/**
 * Zod schema for inserting sharedFacts rows to database
 * Generated from Drizzle table definition: tables.sharedFacts
 */
export const SharedFactsInsertSchema: BuildSchema<'insert', typeof tables.sharedFacts['_']['columns'], undefined, undefined> = createInsertSchema(tables.sharedFacts)

/**
 * TypeScript type for sharedFacts row (Select)
 */
export type SharedFactsRow = z.infer<typeof SharedFactsSelectSchema>

/**
 * TypeScript type for sharedFacts insert
 */
export type SharedFactsInsert = z.infer<typeof SharedFactsInsertSchema>

// =============================================================================
// SiteCollaborators Schemas
// =============================================================================

/**
 * Zod schema for selecting siteCollaborators rows from database
 * Generated from Drizzle table definition: tables.siteCollaborators
 */
export const SiteCollaboratorsSelectSchema: BuildSchema<'select', typeof tables.siteCollaborators['_']['columns'], undefined, undefined> = createSelectSchema(tables.siteCollaborators)

/**
 * Zod schema for inserting siteCollaborators rows to database
 * Generated from Drizzle table definition: tables.siteCollaborators
 */
export const SiteCollaboratorsInsertSchema: BuildSchema<'insert', typeof tables.siteCollaborators['_']['columns'], undefined, undefined> = createInsertSchema(tables.siteCollaborators)

/**
 * TypeScript type for siteCollaborators row (Select)
 */
export type SiteCollaboratorsRow = z.infer<typeof SiteCollaboratorsSelectSchema>

/**
 * TypeScript type for siteCollaborators insert
 */
export type SiteCollaboratorsInsert = z.infer<typeof SiteCollaboratorsInsertSchema>

// =============================================================================
// Sites Schemas
// =============================================================================

/**
 * Zod schema for selecting sites rows from database
 * Generated from Drizzle table definition: tables.sites
 */
export const SitesSelectSchema: BuildSchema<'select', typeof tables.sites['_']['columns'], undefined, undefined> = createSelectSchema(tables.sites)

/**
 * Zod schema for inserting sites rows to database
 * Generated from Drizzle table definition: tables.sites
 */
export const SitesInsertSchema: BuildSchema<'insert', typeof tables.sites['_']['columns'], undefined, undefined> = createInsertSchema(tables.sites)

/**
 * TypeScript type for sites row (Select)
 */
export type SitesRow = z.infer<typeof SitesSelectSchema>

/**
 * TypeScript type for sites insert
 */
export type SitesInsert = z.infer<typeof SitesInsertSchema>

// =============================================================================
// SsoIdentities Schemas
// =============================================================================

/**
 * Zod schema for selecting ssoIdentities rows from database
 * Generated from Drizzle table definition: tables.ssoIdentities
 */
export const SsoIdentitiesSelectSchema: BuildSchema<'select', typeof tables.ssoIdentities['_']['columns'], undefined, undefined> = createSelectSchema(tables.ssoIdentities)

/**
 * Zod schema for inserting ssoIdentities rows to database
 * Generated from Drizzle table definition: tables.ssoIdentities
 */
export const SsoIdentitiesInsertSchema: BuildSchema<'insert', typeof tables.ssoIdentities['_']['columns'], undefined, undefined> = createInsertSchema(tables.ssoIdentities)

/**
 * TypeScript type for ssoIdentities row (Select)
 */
export type SsoIdentitiesRow = z.infer<typeof SsoIdentitiesSelectSchema>

/**
 * TypeScript type for ssoIdentities insert
 */
export type SsoIdentitiesInsert = z.infer<typeof SsoIdentitiesInsertSchema>

// =============================================================================
// Subscriptions Schemas
// =============================================================================

/**
 * Zod schema for selecting subscriptions rows from database
 * Generated from Drizzle table definition: tables.subscriptions
 */
export const SubscriptionsSelectSchema: BuildSchema<'select', typeof tables.subscriptions['_']['columns'], undefined, undefined> = createSelectSchema(tables.subscriptions)

/**
 * Zod schema for inserting subscriptions rows to database
 * Generated from Drizzle table definition: tables.subscriptions
 */
export const SubscriptionsInsertSchema: BuildSchema<'insert', typeof tables.subscriptions['_']['columns'], undefined, undefined> = createInsertSchema(tables.subscriptions)

/**
 * TypeScript type for subscriptions row (Select)
 */
export type SubscriptionsRow = z.infer<typeof SubscriptionsSelectSchema>

/**
 * TypeScript type for subscriptions insert
 */
export type SubscriptionsInsert = z.infer<typeof SubscriptionsInsertSchema>

// =============================================================================
// SyncMetadata Schemas
// =============================================================================

/**
 * Zod schema for selecting syncMetadata rows from database
 * Generated from Drizzle table definition: tables.syncMetadata
 */
export const SyncMetadataSelectSchema: BuildSchema<'select', typeof tables.syncMetadata['_']['columns'], undefined, undefined> = createSelectSchema(tables.syncMetadata)

/**
 * Zod schema for inserting syncMetadata rows to database
 * Generated from Drizzle table definition: tables.syncMetadata
 */
export const SyncMetadataInsertSchema: BuildSchema<'insert', typeof tables.syncMetadata['_']['columns'], undefined, undefined> = createInsertSchema(tables.syncMetadata)

/**
 * TypeScript type for syncMetadata row (Select)
 */
export type SyncMetadataRow = z.infer<typeof SyncMetadataSelectSchema>

/**
 * TypeScript type for syncMetadata insert
 */
export type SyncMetadataInsert = z.infer<typeof SyncMetadataInsertSchema>

// =============================================================================
// Tags Schemas
// =============================================================================

/**
 * Zod schema for selecting tags rows from database
 * Generated from Drizzle table definition: tables.tags
 */
export const TagsSelectSchema: BuildSchema<'select', typeof tables.tags['_']['columns'], undefined, undefined> = createSelectSchema(tables.tags)

/**
 * Zod schema for inserting tags rows to database
 * Generated from Drizzle table definition: tables.tags
 */
export const TagsInsertSchema: BuildSchema<'insert', typeof tables.tags['_']['columns'], undefined, undefined> = createInsertSchema(tables.tags)

/**
 * TypeScript type for tags row (Select)
 */
export type TagsRow = z.infer<typeof TagsSelectSchema>

/**
 * TypeScript type for tags insert
 */
export type TagsInsert = z.infer<typeof TagsInsertSchema>

// =============================================================================
// TaskSubmissions Schemas
// =============================================================================

/**
 * Zod schema for selecting taskSubmissions rows from database
 * Generated from Drizzle table definition: tables.taskSubmissions
 */
export const TaskSubmissionsSelectSchema: BuildSchema<'select', typeof tables.taskSubmissions['_']['columns'], undefined, undefined> = createSelectSchema(tables.taskSubmissions)

/**
 * Zod schema for inserting taskSubmissions rows to database
 * Generated from Drizzle table definition: tables.taskSubmissions
 */
export const TaskSubmissionsInsertSchema: BuildSchema<'insert', typeof tables.taskSubmissions['_']['columns'], undefined, undefined> = createInsertSchema(tables.taskSubmissions)

/**
 * TypeScript type for taskSubmissions row (Select)
 */
export type TaskSubmissionsRow = z.infer<typeof TaskSubmissionsSelectSchema>

/**
 * TypeScript type for taskSubmissions insert
 */
export type TaskSubmissionsInsert = z.infer<typeof TaskSubmissionsInsertSchema>

// =============================================================================
// TenantProviderConfigs Schemas
// =============================================================================

/**
 * Zod schema for selecting tenantProviderConfigs rows from database
 * Generated from Drizzle table definition: tables.tenantProviderConfigs
 */
export const TenantProviderConfigsSelectSchema: BuildSchema<'select', typeof tables.tenantProviderConfigs['_']['columns'], undefined, undefined> = createSelectSchema(tables.tenantProviderConfigs)

/**
 * Zod schema for inserting tenantProviderConfigs rows to database
 * Generated from Drizzle table definition: tables.tenantProviderConfigs
 */
export const TenantProviderConfigsInsertSchema: BuildSchema<'insert', typeof tables.tenantProviderConfigs['_']['columns'], undefined, undefined> = createInsertSchema(tables.tenantProviderConfigs)

/**
 * TypeScript type for tenantProviderConfigs row (Select)
 */
export type TenantProviderConfigsRow = z.infer<typeof TenantProviderConfigsSelectSchema>

/**
 * TypeScript type for tenantProviderConfigs insert
 */
export type TenantProviderConfigsInsert = z.infer<typeof TenantProviderConfigsInsertSchema>

// =============================================================================
// Tenants Schemas
// =============================================================================

/**
 * Zod schema for selecting tenants rows from database
 * Generated from Drizzle table definition: tables.tenants
 */
export const TenantsSelectSchema: BuildSchema<'select', typeof tables.tenants['_']['columns'], undefined, undefined> = createSelectSchema(tables.tenants)

/**
 * Zod schema for inserting tenants rows to database
 * Generated from Drizzle table definition: tables.tenants
 */
export const TenantsInsertSchema: BuildSchema<'insert', typeof tables.tenants['_']['columns'], undefined, undefined> = createInsertSchema(tables.tenants)

/**
 * TypeScript type for tenants row (Select)
 */
export type TenantsRow = z.infer<typeof TenantsSelectSchema>

/**
 * TypeScript type for tenants insert
 */
export type TenantsInsert = z.infer<typeof TenantsInsertSchema>

// =============================================================================
// TicketComments Schemas
// =============================================================================

/**
 * Zod schema for selecting ticketComments rows from database
 * Generated from Drizzle table definition: tables.ticketComments
 */
export const TicketCommentsSelectSchema: BuildSchema<'select', typeof tables.ticketComments['_']['columns'], undefined, undefined> = createSelectSchema(tables.ticketComments)

/**
 * Zod schema for inserting ticketComments rows to database
 * Generated from Drizzle table definition: tables.ticketComments
 */
export const TicketCommentsInsertSchema: BuildSchema<'insert', typeof tables.ticketComments['_']['columns'], undefined, undefined> = createInsertSchema(tables.ticketComments)

/**
 * TypeScript type for ticketComments row (Select)
 */
export type TicketCommentsRow = z.infer<typeof TicketCommentsSelectSchema>

/**
 * TypeScript type for ticketComments insert
 */
export type TicketCommentsInsert = z.infer<typeof TicketCommentsInsertSchema>

// =============================================================================
// TicketLabelAssignments Schemas
// =============================================================================

/**
 * Zod schema for selecting ticketLabelAssignments rows from database
 * Generated from Drizzle table definition: tables.ticketLabelAssignments
 */
export const TicketLabelAssignmentsSelectSchema: BuildSchema<'select', typeof tables.ticketLabelAssignments['_']['columns'], undefined, undefined> = createSelectSchema(tables.ticketLabelAssignments)

/**
 * Zod schema for inserting ticketLabelAssignments rows to database
 * Generated from Drizzle table definition: tables.ticketLabelAssignments
 */
export const TicketLabelAssignmentsInsertSchema: BuildSchema<'insert', typeof tables.ticketLabelAssignments['_']['columns'], undefined, undefined> = createInsertSchema(tables.ticketLabelAssignments)

/**
 * TypeScript type for ticketLabelAssignments row (Select)
 */
export type TicketLabelAssignmentsRow = z.infer<typeof TicketLabelAssignmentsSelectSchema>

/**
 * TypeScript type for ticketLabelAssignments insert
 */
export type TicketLabelAssignmentsInsert = z.infer<typeof TicketLabelAssignmentsInsertSchema>

// =============================================================================
// TicketLabels Schemas
// =============================================================================

/**
 * Zod schema for selecting ticketLabels rows from database
 * Generated from Drizzle table definition: tables.ticketLabels
 */
export const TicketLabelsSelectSchema: BuildSchema<'select', typeof tables.ticketLabels['_']['columns'], undefined, undefined> = createSelectSchema(tables.ticketLabels)

/**
 * Zod schema for inserting ticketLabels rows to database
 * Generated from Drizzle table definition: tables.ticketLabels
 */
export const TicketLabelsInsertSchema: BuildSchema<'insert', typeof tables.ticketLabels['_']['columns'], undefined, undefined> = createInsertSchema(tables.ticketLabels)

/**
 * TypeScript type for ticketLabels row (Select)
 */
export type TicketLabelsRow = z.infer<typeof TicketLabelsSelectSchema>

/**
 * TypeScript type for ticketLabels insert
 */
export type TicketLabelsInsert = z.infer<typeof TicketLabelsInsertSchema>

// =============================================================================
// Tickets Schemas
// =============================================================================

/**
 * Zod schema for selecting tickets rows from database
 * Generated from Drizzle table definition: tables.tickets
 */
export const TicketsSelectSchema: BuildSchema<'select', typeof tables.tickets['_']['columns'], undefined, undefined> = createSelectSchema(tables.tickets)

/**
 * Zod schema for inserting tickets rows to database
 * Generated from Drizzle table definition: tables.tickets
 */
export const TicketsInsertSchema: BuildSchema<'insert', typeof tables.tickets['_']['columns'], undefined, undefined> = createInsertSchema(tables.tickets)

/**
 * TypeScript type for tickets row (Select)
 */
export type TicketsRow = z.infer<typeof TicketsSelectSchema>

/**
 * TypeScript type for tickets insert
 */
export type TicketsInsert = z.infer<typeof TicketsInsertSchema>

// =============================================================================
// UnreconciledWebhooks Schemas
// =============================================================================

/**
 * Zod schema for selecting unreconciledWebhooks rows from database
 * Generated from Drizzle table definition: tables.unreconciledWebhooks
 */
export const UnreconciledWebhooksSelectSchema: BuildSchema<'select', typeof tables.unreconciledWebhooks['_']['columns'], undefined, undefined> = createSelectSchema(tables.unreconciledWebhooks)

/**
 * Zod schema for inserting unreconciledWebhooks rows to database
 * Generated from Drizzle table definition: tables.unreconciledWebhooks
 */
export const UnreconciledWebhooksInsertSchema: BuildSchema<'insert', typeof tables.unreconciledWebhooks['_']['columns'], undefined, undefined> = createInsertSchema(tables.unreconciledWebhooks)

/**
 * TypeScript type for unreconciledWebhooks row (Select)
 */
export type UnreconciledWebhooksRow = z.infer<typeof UnreconciledWebhooksSelectSchema>

/**
 * TypeScript type for unreconciledWebhooks insert
 */
export type UnreconciledWebhooksInsert = z.infer<typeof UnreconciledWebhooksInsertSchema>

// =============================================================================
// UsageMeters Schemas
// =============================================================================

/**
 * Zod schema for selecting usageMeters rows from database
 * Generated from Drizzle table definition: tables.usageMeters
 */
export const UsageMetersSelectSchema: BuildSchema<'select', typeof tables.usageMeters['_']['columns'], undefined, undefined> = createSelectSchema(tables.usageMeters)

/**
 * Zod schema for inserting usageMeters rows to database
 * Generated from Drizzle table definition: tables.usageMeters
 */
export const UsageMetersInsertSchema: BuildSchema<'insert', typeof tables.usageMeters['_']['columns'], undefined, undefined> = createInsertSchema(tables.usageMeters)

/**
 * TypeScript type for usageMeters row (Select)
 */
export type UsageMetersRow = z.infer<typeof UsageMetersSelectSchema>

/**
 * TypeScript type for usageMeters insert
 */
export type UsageMetersInsert = z.infer<typeof UsageMetersInsertSchema>

// =============================================================================
// UserApiKeys Schemas
// =============================================================================

/**
 * Zod schema for selecting userApiKeys rows from database
 * Generated from Drizzle table definition: tables.userApiKeys
 */
export const UserApiKeysSelectSchema: BuildSchema<'select', typeof tables.userApiKeys['_']['columns'], undefined, undefined> = createSelectSchema(tables.userApiKeys)

/**
 * Zod schema for inserting userApiKeys rows to database
 * Generated from Drizzle table definition: tables.userApiKeys
 */
export const UserApiKeysInsertSchema: BuildSchema<'insert', typeof tables.userApiKeys['_']['columns'], undefined, undefined> = createInsertSchema(tables.userApiKeys)

/**
 * TypeScript type for userApiKeys row (Select)
 */
export type UserApiKeysRow = z.infer<typeof UserApiKeysSelectSchema>

/**
 * TypeScript type for userApiKeys insert
 */
export type UserApiKeysInsert = z.infer<typeof UserApiKeysInsertSchema>

// =============================================================================
// UserDevices Schemas
// =============================================================================

/**
 * Zod schema for selecting userDevices rows from database
 * Generated from Drizzle table definition: tables.userDevices
 */
export const UserDevicesSelectSchema: BuildSchema<'select', typeof tables.userDevices['_']['columns'], undefined, undefined> = createSelectSchema(tables.userDevices)

/**
 * Zod schema for inserting userDevices rows to database
 * Generated from Drizzle table definition: tables.userDevices
 */
export const UserDevicesInsertSchema: BuildSchema<'insert', typeof tables.userDevices['_']['columns'], undefined, undefined> = createInsertSchema(tables.userDevices)

/**
 * TypeScript type for userDevices row (Select)
 */
export type UserDevicesRow = z.infer<typeof UserDevicesSelectSchema>

/**
 * TypeScript type for userDevices insert
 */
export type UserDevicesInsert = z.infer<typeof UserDevicesInsertSchema>

// =============================================================================
// Users Schemas
// =============================================================================

/**
 * Zod schema for selecting users rows from database
 * Generated from Drizzle table definition: tables.users
 */
export const UsersSelectSchema: BuildSchema<'select', typeof tables.users['_']['columns'], undefined, undefined> = createSelectSchema(tables.users)

/**
 * Zod schema for inserting users rows to database
 * Generated from Drizzle table definition: tables.users
 */
export const UsersInsertSchema: BuildSchema<'insert', typeof tables.users['_']['columns'], undefined, undefined> = createInsertSchema(tables.users)

/**
 * TypeScript type for users row (Select)
 */
export type UsersRow = z.infer<typeof UsersSelectSchema>

/**
 * TypeScript type for users insert
 */
export type UsersInsert = z.infer<typeof UsersInsertSchema>

// =============================================================================
// Videos Schemas
// =============================================================================

/**
 * Zod schema for selecting videos rows from database
 * Generated from Drizzle table definition: tables.videos
 */
export const VideosSelectSchema: BuildSchema<'select', typeof tables.videos['_']['columns'], undefined, undefined> = createSelectSchema(tables.videos)

/**
 * Zod schema for inserting videos rows to database
 * Generated from Drizzle table definition: tables.videos
 */
export const VideosInsertSchema: BuildSchema<'insert', typeof tables.videos['_']['columns'], undefined, undefined> = createInsertSchema(tables.videos)

/**
 * TypeScript type for videos row (Select)
 */
export type VideosRow = z.infer<typeof VideosSelectSchema>

/**
 * TypeScript type for videos insert
 */
export type VideosInsert = z.infer<typeof VideosInsertSchema>

// =============================================================================
// Waitlist Schemas
// =============================================================================

/**
 * Zod schema for selecting waitlist rows from database
 * Generated from Drizzle table definition: tables.waitlist
 */
export const WaitlistSelectSchema: BuildSchema<'select', typeof tables.waitlist['_']['columns'], undefined, undefined> = createSelectSchema(tables.waitlist)

/**
 * Zod schema for inserting waitlist rows to database
 * Generated from Drizzle table definition: tables.waitlist
 */
export const WaitlistInsertSchema: BuildSchema<'insert', typeof tables.waitlist['_']['columns'], undefined, undefined> = createInsertSchema(tables.waitlist)

/**
 * TypeScript type for waitlist row (Select)
 */
export type WaitlistRow = z.infer<typeof WaitlistSelectSchema>

/**
 * TypeScript type for waitlist insert
 */
export type WaitlistInsert = z.infer<typeof WaitlistInsertSchema>

// =============================================================================
// WorkspaceInferenceConfigs Schemas
// =============================================================================

/**
 * Zod schema for selecting workspaceInferenceConfigs rows from database
 * Generated from Drizzle table definition: tables.workspaceInferenceConfigs
 */
export const WorkspaceInferenceConfigsSelectSchema: BuildSchema<'select', typeof tables.workspaceInferenceConfigs['_']['columns'], undefined, undefined> = createSelectSchema(tables.workspaceInferenceConfigs)

/**
 * Zod schema for inserting workspaceInferenceConfigs rows to database
 * Generated from Drizzle table definition: tables.workspaceInferenceConfigs
 */
export const WorkspaceInferenceConfigsInsertSchema: BuildSchema<'insert', typeof tables.workspaceInferenceConfigs['_']['columns'], undefined, undefined> = createInsertSchema(tables.workspaceInferenceConfigs)

/**
 * TypeScript type for workspaceInferenceConfigs row (Select)
 */
export type WorkspaceInferenceConfigsRow = z.infer<typeof WorkspaceInferenceConfigsSelectSchema>

/**
 * TypeScript type for workspaceInferenceConfigs insert
 */
export type WorkspaceInferenceConfigsInsert = z.infer<typeof WorkspaceInferenceConfigsInsertSchema>

// =============================================================================
// YjsDocumentPatches Schemas
// =============================================================================

/**
 * Zod schema for selecting yjsDocumentPatches rows from database
 * Generated from Drizzle table definition: tables.yjsDocumentPatches
 */
export const YjsDocumentPatchesSelectSchema: BuildSchema<'select', typeof tables.yjsDocumentPatches['_']['columns'], undefined, undefined> = createSelectSchema(tables.yjsDocumentPatches)

/**
 * Zod schema for inserting yjsDocumentPatches rows to database
 * Generated from Drizzle table definition: tables.yjsDocumentPatches
 */
export const YjsDocumentPatchesInsertSchema: BuildSchema<'insert', typeof tables.yjsDocumentPatches['_']['columns'], undefined, undefined> = createInsertSchema(tables.yjsDocumentPatches)

/**
 * TypeScript type for yjsDocumentPatches row (Select)
 */
export type YjsDocumentPatchesRow = z.infer<typeof YjsDocumentPatchesSelectSchema>

/**
 * TypeScript type for yjsDocumentPatches insert
 */
export type YjsDocumentPatchesInsert = z.infer<typeof YjsDocumentPatchesInsertSchema>

// =============================================================================
// YjsDocuments Schemas
// =============================================================================

/**
 * Zod schema for selecting yjsDocuments rows from database
 * Generated from Drizzle table definition: tables.yjsDocuments
 */
export const YjsDocumentsSelectSchema: BuildSchema<'select', typeof tables.yjsDocuments['_']['columns'], undefined, undefined> = createSelectSchema(tables.yjsDocuments)

/**
 * Zod schema for inserting yjsDocuments rows to database
 * Generated from Drizzle table definition: tables.yjsDocuments
 */
export const YjsDocumentsInsertSchema: BuildSchema<'insert', typeof tables.yjsDocuments['_']['columns'], undefined, undefined> = createInsertSchema(tables.yjsDocuments)

/**
 * TypeScript type for yjsDocuments row (Select)
 */
export type YjsDocumentsRow = z.infer<typeof YjsDocumentsSelectSchema>

/**
 * TypeScript type for yjsDocuments insert
 */
export type YjsDocumentsInsert = z.infer<typeof YjsDocumentsInsertSchema>
