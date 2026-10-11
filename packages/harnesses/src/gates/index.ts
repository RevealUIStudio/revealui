/**
 * Gates — canonical parsers/data shared by the fleet's security + doc-currency
 * gate machinery (GAP-408 control-layer redesign). See the module-level docs
 * on each export for what consumes it and why it lives here instead of a
 * vendored per-repo copy.
 */

export type {
  ReviewCheckRun,
  ReviewCheckSelector,
  ReviewCiContext,
  ReviewReceipt,
  ReviewReceiptContext,
  ReviewReceiptEnvelope,
  ReviewReceiptResult,
  ReviewWorkflowExecution,
  ReviewWorkflowRun,
} from '@revealui/security/review-receipt';
export {
  canonicalReviewReceipt,
  canonicalReviewReceiptEnvelope,
  hasCompleteReviewWorkflowAttempt,
  hasReviewReceiptCiCheck,
  hasReviewReceiptSecurityChecks,
  isSupportedReviewHeadRepository,
  MAX_REVIEW_WORKFLOW_ATTEMPTS,
  parseReviewCiContextLog,
  parseReviewCodeqlContextLog,
  parseReviewHeadRepositories,
  parseReviewReceiptEnvelope,
  REVIEW_CI_CONTEXT_STEP,
  REVIEW_RECEIPT_SCHEMA,
  REVIEW_RECEIPT_SECURITY_CHECKS,
  resolveReviewRequiredChecks,
  reviewReceiptCheckEvidenceSha256,
  reviewReceiptReviewEvidenceSha256,
  reviewWorkflowContextStep,
  signReviewReceipt,
  validReviewCheckSelector,
  validReviewCiContext,
  validReviewHeadRepositories,
  verifyReviewReceipt,
} from '@revealui/security/review-receipt';
export {
  classifySecurityPaths,
  classifySecurityPathsAtApiLimit,
  MAX_CLASSIFIABLE_SECURITY_PATHS,
  SECURITY_PATH_CLASSIFIER_VERSION,
  SECURITY_PATH_MARKERS,
  SECURITY_SNAPSHOT_CLASSIFIER_VERSION,
} from '@revealui/security/security-path-classifier';
export type {
  DeadInboundLink,
  ScanInboundLinksInput,
  ScannedFile,
} from './archive-check.js';
export {
  ARCHIVE_URL_PREFIX,
  countOccurrences,
  isHistoricalPath,
  JV_HISTORICAL_MARKERS,
  REVEALUI_HISTORICAL_MARKERS,
  scanInboundLinks,
} from './archive-check.js';
export type { DispositionGateResult } from './disposition-command-gate.js';
export {
  checkDispositionCommand,
  isGhPrMergeCommand,
  isSecuritySelfClearCommand,
} from './disposition-command-gate.js';
export type { DetectionRule } from './doc-currency-shared-rules.js';
export {
  COMMON_EXON,
  SHARED_DETECTION_RULES,
  STRIPE_LIVE_EXON,
} from './doc-currency-shared-rules.js';
export type {
  ClearResult,
  CommentLike,
  EvaluateInput,
  EvaluateResult,
  HoldResult,
  NoMarkerResult,
  ReviewLike,
  Verdict,
  VerdictRecord,
} from './guardrail2-verdict.js';
export {
  APPROVE,
  collectVerdicts,
  evaluateGuardrail2,
  MARKER_CLOSE,
  MARKER_OPEN,
  REQUEST_CHANGES,
  verdictForBody,
} from './guardrail2-verdict.js';
export type {
  GapRecord,
  GapYamlMigration,
  PlanningRecord,
  PlanningValue,
} from './planning-yaml.js';
export {
  migrateGapYaml,
  PLANNING_YAML_LIMITS,
  PlanningYamlError,
  parseGapYaml,
  parsePlanningYaml,
  serializeGapYaml,
} from './planning-yaml.js';
export type {
  ExtractedCommentBody,
  PublicCommentGateResult,
} from './public-security-comment-gate.js';
export {
  checkPublicSecurityComment,
  extractCommentBody,
  isGithubCommentCommand,
  PUBLIC_VERDICT_MAX_CHARS,
  renderPublicGuardrail2Comment,
} from './public-security-comment-gate.js';
export type { LabelGateResult, StatusCheckLike } from './sec-review-label-gate.js';
export {
  checkSecReviewLabelApply,
  evaluateSecurityAuditRollup,
  isSecReviewApprovedLabelAdd,
  REQUIRED_SECURITY_AUDIT_CHECKS,
  SEC_REVIEW_APPROVED_LABEL,
} from './sec-review-label-gate.js';
export type {
  OwnerOverrideComment,
  OwnerOverrideContext,
  OwnerOverrideResult,
} from './signed-override.js';
export {
  buildOwnerOverrideComment,
  buildOwnerOverridePayload,
  OWNER_OVERRIDE_BEGIN,
  OWNER_OVERRIDE_END,
  OWNER_OVERRIDE_IDENTITY,
  OWNER_OVERRIDE_NAMESPACE,
  verifyOwnerOverrideComments,
} from './signed-override.js';
