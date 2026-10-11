/** Configure shadow metadata or provision its dedicated signer through one maintained path. */
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReviewHeadRepositories } from '@revealui/security/review-receipt';
import { GitHubAppClient } from '../src/github-app.js';
import { readReceiptPolicy, readReceiptPolicySettings } from '../src/receipt-policy.js';

export interface ShadowConfig {
  flyApp: string;
  repositoryFullName: string;
  repositoryId: number;
  controllerAppId: number;
  trustedReviewer: {
    appId: number;
    id: number;
    login: string;
    model: string;
    policyVersion: string;
  };
  allowedHeadRepositories?: readonly { id: number; fullName: string }[];
  policyVersion: string;
  maxLifetimeMs: number;
  requiredChecks: unknown[];
}

const configDir = join(dirname(fileURLToPath(import.meta.url)), '../config');

/** Pure metadata plan: does not inspect, generate, read, or replace any signer key. */
export function makeConfigurationPlan(config: ShadowConfig) {
  if (!/^[A-Za-z0-9-]+$/.test(config.flyApp)) throw new Error('invalid Fly app name');
  if (!Number.isSafeInteger(config.repositoryId) || config.repositoryId <= 0)
    throw new Error('invalid repository ID');
  if (
    !Number.isSafeInteger(config.controllerAppId) ||
    config.controllerAppId <= 0 ||
    !config.trustedReviewer ||
    !Number.isSafeInteger(config.trustedReviewer.appId) ||
    config.trustedReviewer.appId <= 0 ||
    config.trustedReviewer.appId === config.controllerAppId
  )
    throw new Error('reviewer App must be valid and independent of controller App');
  const allowed = parseReviewHeadRepositories(JSON.stringify(config.allowedHeadRepositories ?? []));
  const settings = {
    GITHUB_APP_ID: String(config.controllerAppId),
    GITHUB_REPOSITORY_ID: String(config.repositoryId),
    GITHUB_REPOSITORY_FULL_NAME: config.repositoryFullName,
    GITHUB_REVIEWER_APP_ID: String(config.trustedReviewer.appId),
    REVIEW_RECEIPT_MODE: 'shadow',
    REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED: 'false',
    REVIEW_RECEIPT_POLICY_VERSION: config.policyVersion,
    REVIEW_RECEIPT_MAX_LIFETIME_MS: String(config.maxLifetimeMs),
    REVIEW_RECEIPT_REQUIRED_CHECKS: JSON.stringify(config.requiredChecks),
    REVIEW_RECEIPT_REVIEWER_LOGIN: config.trustedReviewer.login,
    REVIEW_RECEIPT_REVIEWER_ID: String(config.trustedReviewer.id),
    REVIEW_RECEIPT_REVIEWER_POLICY_VERSION: config.trustedReviewer.policyVersion,
    REVIEW_RECEIPT_REVIEWER_MODEL: config.trustedReviewer.model,
    REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES: JSON.stringify(allowed),
  };
  const policy = readReceiptPolicySettings(settings);
  if (!policy?.trustedReviewer) throw new Error('trusted reviewer policy is required');
  settings.REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED = policy.requiredChecks.some((check) =>
    Boolean(check.codeql),
  )
    ? 'true'
    : 'false';
  return { app: config.flyApp, settings };
}

export async function configureShadow(
  config: ShadowConfig,
  dryRun = false,
  dependencies: {
    validateLive: (config: ShadowConfig) => void | Promise<void>;
    importSettings: (app: string, settings: Record<string, string>) => Promise<void>;
  } = { validateLive: validateLiveWorkflowConfig, importSettings: importSecrets },
) {
  const plan = makeConfigurationPlan(config);
  if (!dryRun) {
    await dependencies.validateLive(config);
    await dependencies.importSettings(plan.app, plan.settings);
  }
  return plan;
}

export function makeProvisionPlan(config: ShadowConfig, keyId: string) {
  const configuration = makeConfigurationPlan(config);
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(keyId)) throw new Error('invalid receipt key ID');
  const publicPath = join(configDir, 'trusted-keys', `${keyId}.spki`);
  if (existsSync(publicPath)) throw new Error('receipt public key ID already exists');
  const pair = generateKeyPairSync('ed25519');
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const secrets = {
    ...configuration.settings,
    REVIEW_RECEIPT_KEY_ID: keyId,
    REVIEW_RECEIPT_PRIVATE_KEY: privatePem,
  };
  readReceiptPolicy(secrets);
  return { app: config.flyApp, publicPath, publicPem, secrets };
}

/** App credentials are inspected only when explicitly applying a live plan. */
function makeLiveValidationClient(config: ShadowConfig): GitHubAppClient {
  const installationId = Number(process.env.GITHUB_INSTALLATION_ID);
  if (!Number.isSafeInteger(installationId) || installationId <= 0)
    throw new Error('GITHUB_INSTALLATION_ID must identify the controller App installation');
  if (process.env.GITHUB_APP_ID && Number(process.env.GITHUB_APP_ID) !== config.controllerAppId)
    throw new Error('configured controller App identity changed');
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!privateKey) throw new Error('controller App credential is required for live validation');
  return new GitHubAppClient({
    appId: config.controllerAppId,
    installationId,
    repositoryId: config.repositoryId,
    repositoryFullName: config.repositoryFullName,
    privateKey,
    receiptEvaluationEnabled: true,
  });
}

export async function validateLiveWorkflowConfig(
  config: ShadowConfig,
  client?: Pick<GitHubAppClient, 'getRepositoryIdentity' | 'getWorkflowIdentity'>,
): Promise<void> {
  // Validate metadata before inspecting any credential or performing an API operation.
  const plan = makeConfigurationPlan(config);
  const policy = readReceiptPolicySettings(plan.settings);
  if (!policy) throw new Error('trusted reviewer policy is required');
  const workflows = new Map<number, string>();
  for (const selector of policy.requiredChecks) {
    if (selector.workflowId === undefined || selector.workflowPath === undefined) continue;
    const previous = workflows.get(selector.workflowId);
    if (previous && previous !== selector.workflowPath)
      throw new Error('workflow ID maps to multiple configured paths');
    workflows.set(selector.workflowId, selector.workflowPath);
  }
  const app = client ?? makeLiveValidationClient(config);
  const repository = await app.getRepositoryIdentity();
  if (repository.id !== config.repositoryId || repository.fullName !== config.repositoryFullName)
    throw new Error('configured repository identity changed');
  for (const [id, path] of workflows) {
    const workflow = await app.getWorkflowIdentity(id);
    if (workflow.id !== id || workflow.path !== path || workflow.state !== 'active')
      throw new Error(`configured workflow identity changed: ${id}`);
  }
}

export async function importSecrets(
  app: string,
  secrets: Record<string, string>,
  run = spawn,
): Promise<void> {
  const child = run('fly', ['secrets', 'import', '--app', app], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const outcome = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('Fly secret import could not start')));
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Fly secret import failed (exit ${code ?? 'unknown'})`));
    });
  });
  const payload = Object.entries(secrets)
    .map(([name, value]) => `${name}=${value.replace(/\n/g, '\\n')}`)
    .join('\n');
  child.stdin?.end(`${payload}\n`);
  await outcome;
  // Do not relay CLI output: future CLI versions may echo secret values.
}

async function main() {
  const args = process.argv.slice(2);
  const configure =
    args[0] === '--configure' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--dry-run'));
  if (!configure && (args.length !== 2 || args[0] !== '--key-id'))
    throw new Error(
      'usage: pnpm provision:shadow --configure [--dry-run] | --key-id <unique-key-id>',
    );
  const config = JSON.parse(
    readFileSync(join(configDir, 'shadow-policy.json'), 'utf8'),
  ) as ShadowConfig;
  if (configure) {
    const plan = await configureShadow(config, args[1] === '--dry-run');
    process.stdout.write(
      args[1] === '--dry-run'
        ? `${JSON.stringify(plan, null, 2)}\n`
        : `Shadow metadata configured in ${plan.app}; signer preserved.\n`,
    );
    return;
  }
  await validateLiveWorkflowConfig(config);
  const plan = makeProvisionPlan(config, args[1] ?? '');
  await importSecrets(plan.app, plan.secrets);
  mkdirSync(dirname(plan.publicPath), { recursive: true });
  writeFileSync(plan.publicPath, plan.publicPem, { flag: 'wx', mode: 0o644 });
  process.stdout.write(`Shadow signer configured in ${plan.app}; public key: ${plan.publicPath}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'provisioning failed'}\n`);
    process.exitCode = 1;
  });
}
