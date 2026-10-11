import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import type { PublisherIdentity } from './github-app-policy.js';
import type { PublisherIntakeScope } from './publisher-app.js';
import { publisherFail } from './publisher-manifest.js';

export interface PublisherRuntimePolicy {
  version: 1;
  appId: number;
  installationId: number;
  repositoryId: number;
  repositoryFullName: string;
  publisher: PublisherIdentity;
  submitter: PublisherIntakeScope;
  acceptedRuntimeSha256: string;
}

export function parsePublisherRuntimePolicy(value: unknown): PublisherRuntimePolicy {
  const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  const exact = (v: unknown, keys: string[]) =>
    record(v) && Object.keys(v).sort().join(',') === keys.sort().join(',');
  if (
    !(
      record(value) &&
      exact(value, [
        'version',
        'appId',
        'installationId',
        'repositoryId',
        'repositoryFullName',
        'publisher',
        'submitter',
        'acceptedRuntimeSha256',
      ])
    ) ||
    value.version !== 1 ||
    !record(value.publisher) ||
    !record(value.submitter) ||
    !exact(value.publisher, [
      'controllerAppId',
      'reviewerAppId',
      'botId',
      'botLogin',
      'baseBranch',
    ]) ||
    !exact(value.submitter, ['appId', 'installationId', 'repositoryId', 'repositoryFullName']) ||
    ![
      value.appId,
      value.installationId,
      value.repositoryId,
      value.publisher.controllerAppId,
      value.publisher.reviewerAppId,
      value.publisher.botId,
      value.submitter.appId,
      value.submitter.installationId,
    ].every((id) => Number.isSafeInteger(id) && Number(id) > 0) ||
    new Set([
      value.appId,
      value.publisher.controllerAppId,
      value.publisher.reviewerAppId,
      value.submitter.appId,
    ]).size !== 4 ||
    typeof value.repositoryFullName !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.repositoryFullName) ||
    value.submitter.repositoryId !== value.repositoryId ||
    value.submitter.repositoryFullName !== value.repositoryFullName ||
    typeof value.publisher.botLogin !== 'string' ||
    !/^[A-Za-z0-9-]+\[bot\]$/.test(value.publisher.botLogin) ||
    typeof value.publisher.baseBranch !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.publisher.baseBranch) ||
    typeof value.acceptedRuntimeSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.acceptedRuntimeSha256)
  )
    publisherFail('publisher_runtime_unconfigured');
  const policy = structuredClone(value) as unknown as PublisherRuntimePolicy;
  Object.freeze(policy.publisher);
  Object.freeze(policy.submitter);
  return Object.freeze(policy);
}

/** Fixed image account; ambient caller authority never becomes publisher configuration. */
export function assertPublisherEnvironment(
  env: NodeJS.ProcessEnv,
  identity: { uid?: number; gid?: number; groups: number[]; cwd: string },
): void {
  const allowed = new Set([
    'PATH',
    'HOME',
    'NODE_ENV',
    'PORT',
    'HOSTNAME',
    'NODE_VERSION',
    'YARN_VERSION',
    'REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY',
    'REVEALFLEET_PUBLISHER_DATABASE_URL',
  ]);
  if (
    identity.uid !== 1001 ||
    identity.gid !== 1001 ||
    identity.groups.some((group) => group !== 1001) ||
    identity.cwd !== '/app' ||
    env.HOME !== '/var/lib/revealfleet/publisher' ||
    env.NODE_ENV !== 'production' ||
    Object.keys(env).some((key) => !allowed.has(key))
  )
    publisherFail('publisher_runtime_authority_denied');
}

/** Follow only internal package links; reject escaping links and mutable code/config/dependencies. */
export function assertPublisherFilesystem(root: string): void {
  const seen = new Set<string>();
  const visit = (file: string) => {
    const link = lstatSync(file);
    const target = realpathSync(file);
    const stat = statSync(file);
    if (
      (target !== root && !target.startsWith(`${root}/`)) ||
      link.uid !== 0 ||
      link.gid !== 0 ||
      stat.uid !== 0 ||
      stat.gid !== 0
    )
      publisherFail('publisher_runtime_authority_denied');
    accessSync(file, constants.R_OK | (stat.isDirectory() ? constants.X_OK : 0));
    let writable = false;
    try {
      accessSync(file, constants.W_OK);
      writable = true;
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EACCES')
        throw error;
    }
    if (writable) publisherFail('publisher_runtime_authority_denied');
    if (seen.has(target)) return;
    seen.add(target);
    if (stat.isDirectory()) for (const name of readdirSync(file)) visit(join(file, name));
  };
  visit(root);
}

export function loadPublisherRuntimePolicy(): PublisherRuntimePolicy {
  assertPublisherEnvironment(process.env, {
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    groups: process.getgroups?.() ?? [],
    cwd: process.cwd(),
  });
  assertPublisherFilesystem('/app');
  const policy = parsePublisherRuntimePolicy(
    JSON.parse(readFileSync('/app/config/publisher-policy.json', 'utf8')),
  );
  if (
    createHash('sha256').update(readFileSync('/app/dist/publisher-run.js')).digest('hex') !==
    policy.acceptedRuntimeSha256
  )
    publisherFail('publisher_runtime_source_unaccepted');
  return policy;
}
