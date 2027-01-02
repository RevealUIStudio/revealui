/**
 * @revealui/db/schema/rest - REST API Schemas (NeonDB)
 *
 * All database schemas for REST API operations, excluding vector-specific tables.
 * This includes:
 * - Users, sessions, authentication
 * - Sites, pages, admin content
 * - Media, posts, metadata
 * - Agent contexts, conversations, actions (but NOT agent_memories)
 */

// Export agent schemas  -  agentMemories lives in NeonDB (same as all other tables)
// despite having a vector column, because its FK constraints reference NeonDB tables.
export * from './accounts.js';
// Export all REST schemas
export * from './admin.js';
export {
  type AgentAction,
  type AgentActionScope,
  type AgentContext,
  type AgentCreditBalance,
  type AgentMemory,
  type AgentTaskUsage,
  type AiMemorySession,
  agentActions,
  agentContexts,
  agentCreditBalance,
  agentCreditEvents,
  agentMemories,
  agentTaskUsage,
  aiMemorySessions,
  type Conversation,
  conversations,
  messages,
  type NewAgentAction,
  type NewAgentContext,
  type NewAgentCreditBalance,
  type NewAgentCreditEvent,
  type NewAgentTaskUsage,
  type NewAiMemorySession,
  type NewConversation,
  type NewRegisteredAgent,
  type RegisteredAgent,
  registeredAgents,
  syncMetadata,
  userDevices,
} from './agents.js';
export * from './api-keys.js';
export * from './app-logs.js';
export * from './audit-anchors.js';
export * from './audit-log.js';
export * from './budgets.js';
export * from './circuit-breaker.js';
export * from './cms-collections.js';
export * from './code-provenance.js';
export * from './collab-edits.js';
export * from './coordination.js';
export * from './crdt-operations.js';
export * from './crm.js';
export * from './edit-sessions.js';
export * from './error-events.js';
export * from './gdpr.js';
export * from './idempotency.js';
export * from './inference-configs.js';
export * from './jobs.js';
export * from './kit-fulfillments.js';
export * from './license-jti-revocations.js';
export * from './license-operations.js';
export * from './licenses.js';
export * from './lifecycle-emails.js';
export * from './magic-links.js';
export * from './margin-admission.js';
export * from './marketplace.js';
export * from './mcp-approvals.js';
export * from './mcp-document-operations.js';
export * from './node-ids.js';
export * from './nudges.js';
export * from './oauth-accounts.js';
export * from './pages.js';
export * from './passkeys.js';
export * from './password-reset-tokens.js';
export * from './products.js';
export * from './rate-limits.js';
export * from './revmarket.js';
export * from './shared-facts.js';
export * from './sites.js';
export * from './sso.js';
export * from './tenants.js';
export * from './tickets.js';
export * from './users.js';
export * from './waitlist.js';
export * from './webhook-events.js';
export * from './webhook-reconciliation.js';
export * from './x402-settlements.js';
export * from './yjs-document-patches.js';
export * from './yjs-documents.js';

// Note: Relations are defined in index.ts to avoid circular dependencies
// They reference agentMemories which is in vector.ts, so we don't export them here
// Relations can still be used via the main index.ts export
