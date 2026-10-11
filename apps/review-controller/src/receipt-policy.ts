import { createPrivateKey } from 'node:crypto';
import {
  hasReviewReceiptCiCheck,
  hasReviewReceiptSecurityChecks,
  type ReviewCheckSelector,
  validReviewCheckSelector,
} from '@revealui/security/review-receipt';

export interface ReceiptPolicy {
  mode: 'shadow' | 'publish';
  repositoryFullName: string;
  keyId: string;
  privateKey: string;
  version: string;
  maxLifetimeMs: number;
  requiredChecks: ReviewCheckSelector[];
  trustedReviewer?: { login: string; id: number; policyVersion: string; model: string };
}

/** Missing mode keeps the receipt evaluator disabled; partial opt-in fails closed. */
export type ReceiptPolicySettings = Omit<ReceiptPolicy, 'keyId' | 'privateKey'>;

export function readReceiptPolicySettings(
  env: NodeJS.ProcessEnv,
): ReceiptPolicySettings | undefined {
  const mode = env.REVIEW_RECEIPT_MODE?.trim();
  if (!mode) {
    if (Object.keys(env).some((name) => name.startsWith('REVIEW_RECEIPT_') && env[name]?.trim()))
      throw new Error('REVIEW_RECEIPT_MODE is required when receipt settings are present');
    return undefined;
  }
  if (mode !== 'shadow' && mode !== 'publish')
    throw new Error('REVIEW_RECEIPT_MODE must be shadow or publish');

  const repositoryFullName = required(env, 'GITHUB_REPOSITORY_FULL_NAME');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryFullName))
    throw new Error('GITHUB_REPOSITORY_FULL_NAME must be owner/repository');
  const version = required(env, 'REVIEW_RECEIPT_POLICY_VERSION');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(version))
    throw new Error('invalid REVIEW_RECEIPT_POLICY_VERSION');
  const maxLifetimeMs = Number(required(env, 'REVIEW_RECEIPT_MAX_LIFETIME_MS'));
  if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs < 60_000 || maxLifetimeMs > 86_400_000)
    throw new Error('REVIEW_RECEIPT_MAX_LIFETIME_MS must be between 60000 and 86400000');

  const rawChecks = required(env, 'REVIEW_RECEIPT_REQUIRED_CHECKS');
  if (Buffer.byteLength(rawChecks, 'utf8') > 16 * 1024)
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS exceeds size limit');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawChecks);
  } catch {
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS must be valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 64)
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS must contain 1 to 64 entries');
  const requiredChecks = parsed.map((item) => {
    if (!validReviewCheckSelector(item))
      throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS contains an invalid selector');
    return item;
  });
  const selectorKeys = requiredChecks.map((check) => `${check.appId}:${check.name}`);
  if (new Set(selectorKeys).size !== selectorKeys.length)
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS contains duplicate selectors');
  if (!hasReviewReceiptSecurityChecks(requiredChecks))
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS omits a mandatory security check');
  if (!hasReviewReceiptCiCheck(requiredChecks))
    throw new Error('REVIEW_RECEIPT_REQUIRED_CHECKS omits the trusted CI check');

  const reviewerLogin = env.REVIEW_RECEIPT_REVIEWER_LOGIN?.trim();
  const reviewerIdText = env.REVIEW_RECEIPT_REVIEWER_ID?.trim();
  const reviewerPolicyVersion = env.REVIEW_RECEIPT_REVIEWER_POLICY_VERSION?.trim();
  const reviewerModel = env.REVIEW_RECEIPT_REVIEWER_MODEL?.trim();
  const reviewerFields = [reviewerLogin, reviewerIdText, reviewerPolicyVersion, reviewerModel];
  if (reviewerFields.some(Boolean) && reviewerFields.some((item) => !item))
    throw new Error('trusted reviewer login, ID, policy version, and model must be set together');
  let trustedReviewer: ReceiptPolicy['trustedReviewer'];
  if (reviewerLogin && reviewerIdText && reviewerPolicyVersion && reviewerModel) {
    const id = Number(reviewerIdText);
    if (
      !(
        /^[A-Za-z0-9-]+\[bot\]$/.test(reviewerLogin) &&
        /^[1-9][0-9]*$/.test(reviewerIdText) &&
        Number.isSafeInteger(id) &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(reviewerPolicyVersion) &&
        /^[A-Za-z0-9._-]{1,128}$/.test(reviewerModel)
      )
    )
      throw new Error('invalid trusted reviewer App identity');
    trustedReviewer = {
      login: reviewerLogin,
      id,
      policyVersion: reviewerPolicyVersion,
      model: reviewerModel,
    };
  }

  if (mode === 'publish') {
    if (!trustedReviewer) throw new Error('publish mode requires the trusted reviewer App policy');
    const controllerAppId = Number(required(env, 'GITHUB_APP_ID'));
    const reviewerAppId = Number(required(env, 'GITHUB_REVIEWER_APP_ID'));
    if (
      !Number.isSafeInteger(controllerAppId) ||
      controllerAppId <= 0 ||
      !Number.isSafeInteger(reviewerAppId) ||
      reviewerAppId <= 0 ||
      reviewerAppId === controllerAppId
    )
      throw new Error('publish mode requires independent valid controller and reviewer Apps');
  }

  return {
    mode,
    repositoryFullName,
    version,
    maxLifetimeMs,
    requiredChecks,
    ...(trustedReviewer ? { trustedReviewer } : {}),
  };
}

/** Runtime evaluation still requires a complete, valid dedicated signer. */
export function readReceiptPolicy(env: NodeJS.ProcessEnv): ReceiptPolicy | undefined {
  const settings = readReceiptPolicySettings(env);
  if (!settings) return undefined;
  const keyId = required(env, 'REVIEW_RECEIPT_KEY_ID');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(keyId)) throw new Error('invalid REVIEW_RECEIPT_KEY_ID');
  const privateKey = required(env, 'REVIEW_RECEIPT_PRIVATE_KEY').replace(/\\n/g, '\n');
  if (Buffer.byteLength(privateKey, 'utf8') > 16 * 1024)
    throw new Error('REVIEW_RECEIPT_PRIVATE_KEY exceeds size limit');
  try {
    if (createPrivateKey(privateKey).asymmetricKeyType !== 'ed25519')
      throw new Error('wrong key type');
  } catch {
    throw new Error('REVIEW_RECEIPT_PRIVATE_KEY must be an Ed25519 private key');
  }
  return { ...settings, keyId, privateKey };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim() ?? '';
  if (!value) throw new Error(`${name} is required when REVIEW_RECEIPT_MODE is enabled`);
  return value;
}
