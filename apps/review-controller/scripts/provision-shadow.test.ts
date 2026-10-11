import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { GitHubAppClient } from '../src/github-app.js';

vi.mock('../src/github-app.js', () => ({ GitHubAppClient: vi.fn() }));

import {
  configureShadow,
  importSecrets,
  makeConfigurationPlan,
  makeProvisionPlan,
  validateLiveWorkflowConfig,
} from './provision-shadow.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    generateKeyPairSync: vi.fn(actual.generateKeyPairSync),
    createPrivateKey: vi.fn(actual.createPrivateKey),
  };
});

const config = {
  flyApp: 'revealui-review-controller',
  repositoryFullName: 'RevealUIStudio/revealui',
  repositoryId: 1127197866,
  controllerAppId: 5230487,
  trustedReviewer: {
    appId: 5243869,
    id: 339866117,
    login: 'revealui-trusted-reviewer[bot]',
    model: 'gpt-6.1-sol',
    policyVersion: 'trusted-review-v1',
  },
  allowedHeadRepositories: [],
  policyVersion: 'revealui-review-receipt-shadow-v2',
  maxLifetimeMs: 21_600_000,
  requiredChecks: [
    {
      name: 'CI Feedback',
      appId: 15368,
      workflowId: 220400161,
      workflowPath: '.github/workflows/ci.yml',
      event: 'pull_request',
    },
    { name: 'CodeQL', appId: 57789 },
    ...['Security Gate', 'Dependency Review', 'Secret Scanning (Gitleaks)'].map((name) => ({
      name,
      appId: 15368,
      workflowId: 220400166,
      workflowPath: '.github/workflows/security.yml',
      event: 'pull_request',
    })),
  ],
};

describe('shadow signer provisioning', () => {
  it('checks repository and deduplicated workflow identities through the App client', async () => {
    const client = {
      getRepositoryIdentity: vi.fn(async () => ({
        id: 1127197866,
        fullName: 'RevealUIStudio/revealui',
      })),
      getWorkflowIdentity: vi.fn(async (id: number) => ({
        id,
        path: id === 220400161 ? '.github/workflows/ci.yml' : '.github/workflows/security.yml',
        state: 'active',
      })),
    };
    await validateLiveWorkflowConfig(config, client);
    expect(client.getRepositoryIdentity).toHaveBeenCalledTimes(1);
    expect(client.getWorkflowIdentity.mock.calls).toEqual([[220400161], [220400166]]);
    await expect(
      validateLiveWorkflowConfig({ ...config, repositoryId: 9 }, client),
    ).rejects.toThrow('configured repository identity changed');
    client.getWorkflowIdentity.mockResolvedValue({
      id: 220400161,
      path: '.github/workflows/untrusted.yml',
      state: 'active',
    });
    await expect(validateLiveWorkflowConfig(config, client)).rejects.toThrow(
      'configured workflow identity changed',
    );
  });

  it('rejects conflicting workflow metadata before any App request', async () => {
    const client = { getRepositoryIdentity: vi.fn(), getWorkflowIdentity: vi.fn() };
    const invalid = {
      ...config,
      requiredChecks: config.requiredChecks.map((check) =>
        check.name === 'Dependency Review'
          ? { ...check, workflowPath: '.github/workflows/other.yml' }
          : check,
      ),
    };
    await expect(validateLiveWorkflowConfig(invalid, client)).rejects.toThrow(
      'workflow ID maps to multiple configured paths',
    );
    expect(client.getRepositoryIdentity).not.toHaveBeenCalled();
    expect(client.getWorkflowIdentity).not.toHaveBeenCalled();
  });

  it('generates a distinct Ed25519 key and validates the full shadow policy before import', () => {
    const plan = makeProvisionPlan(config, 'revealui-review-controller-test-key');
    expect(plan.app).toBe('revealui-review-controller');
    expect(plan.publicPath).toContain('trusted-keys/revealui-review-controller-test-key.spki');
    const privateKey = createPrivateKey(plan.secrets.REVIEW_RECEIPT_PRIVATE_KEY);
    const publicKey = createPublicKey(plan.publicPem);
    expect(privateKey.asymmetricKeyType).toBe('ed25519');
    expect(
      verify(
        null,
        Buffer.from('receipt-test'),
        publicKey,
        sign(null, Buffer.from('receipt-test'), privateKey),
      ),
    ).toBe(true);
    expect(plan.secrets.REVIEW_RECEIPT_MODE).toBe('shadow');
    expect(() => makeProvisionPlan({ ...config, requiredChecks: [] }, 'new-key')).toThrow(
      'REVIEW_RECEIPT_REQUIRED_CHECKS',
    );
    expect(() => makeProvisionPlan(config, '../unsafe')).toThrow('invalid receipt key ID');
  });

  it('streams all secrets to Fly in one import without placing values in command arguments', async () => {
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr });
    let command = '';
    let args: readonly string[] = [];
    let input = '';
    stdin.on('data', (chunk: Buffer) => {
      input += chunk.toString();
    });
    stdin.on('end', () => child.emit('close', 0));
    const run = ((file: string, argv: readonly string[], _options: SpawnOptions) => {
      command = file;
      args = argv;
      return child;
    }) as typeof import('node:child_process').spawn;
    await importSecrets(
      'revealui-review-controller',
      {
        REVIEW_RECEIPT_MODE: 'shadow',
        REVIEW_RECEIPT_PRIVATE_KEY: 'line1\nline2',
      },
      run,
    );
    expect(command).toBe('fly');
    expect(args).toEqual(['secrets', 'import', '--app', 'revealui-review-controller']);
    expect(args.join(' ')).not.toContain('line1');
    expect(input).toBe('REVIEW_RECEIPT_MODE=shadow\nREVIEW_RECEIPT_PRIVATE_KEY=line1\\nline2\n');
  });
});

describe('shadow configuration without rotation', () => {
  it('prepares only validated public settings without reading or generating signer material', () => {
    vi.mocked(generateKeyPairSync).mockClear();
    vi.mocked(createPrivateKey).mockClear();
    const plan = makeConfigurationPlan(config);
    expect(generateKeyPairSync).not.toHaveBeenCalled();
    expect(createPrivateKey).not.toHaveBeenCalled();
    expect(plan.settings).toMatchObject({
      GITHUB_REVIEWER_APP_ID: '5243869',
      REVIEW_RECEIPT_REVIEWER_ID: '339866117',
      REVIEW_RECEIPT_REVIEWER_MODEL: 'gpt-6.1-sol',
      REVIEW_RECEIPT_MODE: 'shadow',
      REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES: '[]',
    });
    expect(
      Object.keys(plan.settings).some((name) => /PRIVATE_KEY|KEY_ID|API_KEY|PUBLIC_KEY/.test(name)),
    ).toBe(false);
    expect(Object.keys(plan).sort()).toEqual(['app', 'settings']);
  });
  it('does not perform any external operation for a dry plan', async () => {
    const dependencies = { validateLive: vi.fn(), importSettings: vi.fn(async () => {}) };
    await configureShadow(config, true, dependencies);
    expect(dependencies.validateLive).not.toHaveBeenCalled();
    expect(dependencies.importSettings).not.toHaveBeenCalled();
  });
  it('keeps a dry metadata plan independent of the credential-bearing App client', async () => {
    vi.mocked(GitHubAppClient).mockClear();
    const dependencies = { validateLive: vi.fn(), importSettings: vi.fn(async () => {}) };
    await configureShadow(config, true, dependencies);
    expect(GitHubAppClient).not.toHaveBeenCalled();
    expect(dependencies.validateLive).not.toHaveBeenCalled();
    expect(dependencies.importSettings).not.toHaveBeenCalled();
  });

  it('enables CodeQL evidence only from a validated exact selector', () => {
    expect(makeConfigurationPlan(config).settings.REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED).toBe(
      'false',
    );
    const checks = config.requiredChecks.map((check) =>
      check.name === 'CodeQL'
        ? {
            ...check,
            workflowId: 220400166,
            workflowPath: '.github/workflows/security.yml',
            event: 'pull_request',
            codeql: {
              jobName: 'CodeQL',
              analysisKey: '.github/workflows/security.yml:codeql',
              category: '/language:javascript-typescript/',
              maximumResults: 0,
            },
          }
        : check,
    );
    expect(
      makeConfigurationPlan({ ...config, requiredChecks: checks }).settings
        .REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED,
    ).toBe('true');
    expect(() =>
      makeConfigurationPlan({
        ...config,
        requiredChecks: checks.map((check) =>
          check.name === 'CodeQL' ? { ...check, appId: 15368 } : check,
        ),
      }),
    ).toThrow();
  });

  it('imports only metadata after live identity verification when explicitly applied', async () => {
    const order: string[] = [];
    const dependencies = {
      validateLive: vi.fn(async () => {
        await Promise.resolve();
        order.push('validate');
      }),
      importSettings: vi.fn(async (_app: string, settings: Record<string, string>) => {
        order.push('import');
        expect(settings).not.toHaveProperty('REVIEW_RECEIPT_PRIVATE_KEY');
        expect(settings).not.toHaveProperty('REVIEW_RECEIPT_KEY_ID');
      }),
    };
    await configureShadow(config, false, dependencies);
    expect(order).toEqual(['validate', 'import']);
  });
  it('does not import on failed live provenance validation', async () => {
    const dependencies = {
      validateLive: vi.fn(async () => {
        await Promise.resolve();
        throw new Error('changed');
      }),
      importSettings: vi.fn(async () => {}),
    };
    await expect(configureShadow(config, false, dependencies)).rejects.toThrow('changed');
    expect(dependencies.importSettings).not.toHaveBeenCalled();
  });
  it.each([
    { ...config, trustedReviewer: { ...config.trustedReviewer, appId: config.controllerAppId } },
    { ...config, trustedReviewer: { ...config.trustedReviewer, id: 0 } },
    { ...config, trustedReviewer: { ...config.trustedReviewer, login: 'human-account' } },
    { ...config, policyVersion: 'unsafe policy' },
    { ...config, requiredChecks: [] },
  ])('rejects malformed metadata before any external operation', async (invalid) => {
    const dependencies = { validateLive: vi.fn(), importSettings: vi.fn(async () => {}) };
    await expect(configureShadow(invalid, false, dependencies)).rejects.toThrow();
    expect(dependencies.validateLive).not.toHaveBeenCalled();
    expect(dependencies.importSettings).not.toHaveBeenCalled();
  });
});
