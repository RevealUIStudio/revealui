import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  type ReviewControllerDatabase,
  reviewControllerSchema,
} from '@revealui/db/review-controller';
import { drizzle } from 'drizzle-orm/pglite';
import { describe, expect, it, vi } from 'vitest';
import { createPublisherApp, MAX_PUBLISHER_INTAKE_BYTES } from './publisher-app.js';
import { PostgresPublisherJournal, type PublisherRecord } from './publisher-journal.js';
import { gitBlobSha, PublisherError, publisherTree } from './publisher-manifest.js';
import { assertPublisherEnvironment, parsePublisherRuntimePolicy } from './publisher-runtime.js';
import { authenticateRepositoryApp } from './review-evidence.js';

const scope = {
  appId: 10,
  installationId: 20,
  repositoryId: 30,
  repositoryFullName: 'synthetic/repository',
};
const jwt = 'Bearer header.claims.signature';
const prepared: PublisherRecord = {
  submissionKey: 'a'.repeat(64),
  manifestSha256: 'b'.repeat(64),
  branch: 'revealfleet/publish/12345678-1234-4123-8123-123456789abc',
  stage: 'prepared',
};
const bytes = Buffer.from('scoped source');
const manifest = {
  version: 1,
  submissionId: 'one',
  repositoryId: scope.repositoryId,
  repositoryFullName: scope.repositoryFullName,
  baseSha: 'c'.repeat(40),
  title: 'Source',
  body: '',
  baseTreeSha: publisherTree([]),
  candidateTreeSha: publisherTree([
    { path: 'src/a.ts', mode: '100644', type: 'blob', sha: gitBlobSha(bytes) },
  ]),
  files: [
    {
      path: 'src/a.ts',
      mode: '100644',
      baseBlobSha: null,
      contentBase64: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  ],
};
function intake(auth = true) {
  const publish = vi.fn(async (_value: unknown): Promise<PublisherRecord> => prepared);
  const authenticate = vi.fn(async () => auth);
  const ready = vi.fn(async () => {});
  return {
    app: createPublisherApp({ scope, publish, ready, authenticate }),
    publish,
    authenticate,
    ready,
  };
}
const request = (value: unknown = manifest) =>
  new Request('http://publisher/publish/submit', {
    method: 'POST',
    headers: { authorization: jwt, 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });

describe('independent publisher intake', () => {
  it('authenticates configured scope before immutable manifest enters publication', async () => {
    const f = intake();
    expect((await f.app.request(request())).status).toBe(200);
    expect(f.authenticate).toHaveBeenCalledWith(jwt, scope);
    expect(f.publish.mock.calls[0]?.[0]).toEqual(manifest);
    expect(Object.isFrozen(f.publish.mock.calls[0]?.[0])).toBe(true);
  });
  it('denies caller before any publish effect', async () => {
    const f = intake(false);
    expect((await f.app.request(request())).status).toBe(401);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it.each([
    { ...manifest, repositoryId: 99 },
    { ...manifest, repositoryFullName: 'foreign/repository' },
  ])('denies foreign repository manifests', async (value) => {
    const f = intake();
    expect((await f.app.request(request(value))).status).toBe(403);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it('denies malformed JSON, unknown fields, wrong content type and oversized uploads', async () => {
    const f = intake();
    expect(
      (await f.app.request(request({ ...manifest, credential: 'synthetic-denied' }))).status,
    ).toBe(400);
    for (const [contentType, body, status] of [
      ['application/json', '{', 400],
      ['text/plain', '{}', 415],
      ['application/json', ' '.repeat(MAX_PUBLISHER_INTAKE_BYTES + 1), 413],
    ] as const)
      expect(
        (
          await f.app.request(
            new Request('http://publisher/publish/submit', {
              method: 'POST',
              headers: { authorization: jwt, 'content-type': contentType },
              body,
            }),
          )
        ).status,
      ).toBe(status);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it('fails closed on storage/authentication errors, hides secrets and preserves replay conflicts', async () => {
    const f = intake();
    f.ready.mockRejectedValueOnce(new Error('postgres://secret'));
    expect((await f.app.request(request())).status).toBe(503);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    f.authenticate.mockRejectedValueOnce(new Error('Authorization: sensitive'));
    expect(await (await f.app.request(request())).text()).not.toContain('sensitive');
    f.publish.mockRejectedValueOnce(new PublisherError('publisher_submission_conflict'));
    expect((await f.app.request(request())).status).toBe(409);
    f.publish.mockRejectedValueOnce(new Error('secret-token'));
    expect(await (await f.app.request(request())).text()).toBe(
      '{"error":"publisher_transport_failed"}',
    );
  });
  it('admits only one in-flight operation and releases admission afterwards', async () => {
    const f = intake();
    let release: (() => void) | undefined;
    f.ready.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const pending = f.app.request(request());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect((await f.app.request(request())).status).toBe(503);
    release?.();
    expect((await pending).status).toBe(200);
    expect((await f.app.request(request())).status).toBe(200);
  });
});

describe('App-only repository authentication', () => {
  function transport(failure?: string, credential: unknown = `ghs_${'x'.repeat(36)}`) {
    return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (path === '/app') return Response.json({ id: failure === 'caller' ? 99 : 10 });
      if (path === '/app/installations/20')
        return Response.json({
          id: 20,
          app_id: failure === 'installation' ? 99 : 10,
          suspended_at: failure === 'suspended' ? '2026-10-09' : null,
        });
      if (path.endsWith('/access_tokens')) {
        expect(JSON.parse(String(init?.body))).toEqual({
          repository_ids: [30],
          permissions: { contents: 'read' },
        });
        return failure === 'denied'
          ? new Response('', { status: 403 })
          : Response.json({ token: credential });
      }
      expect(init?.headers).toMatchObject({ authorization: `Bearer ${credential}` });
      return Response.json({
        id: failure === 'repository' ? 99 : 30,
        full_name: 'synthetic/repository',
      });
    });
  }
  it('verifies App, installation and exact repository through GitHub', async () => {
    const fetchImpl = transport();
    expect(await authenticateRepositoryApp(jwt, scope, fetchImpl as typeof fetch)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each(
    [
      `ghs_${'x'.repeat(36)}`,
      `ghs_5256515_${'a'.repeat(160)}.${'b-_'.repeat(100)}.${'c'.repeat(46)}`,
      `ghs_5256515_${'a'.repeat(4000)}.b-_c.signature`,
    ].map((token) => [token.length, token] as const),
  )('accepts opaque installation token of length %i', async (_length, credential) => {
    const fetchImpl = transport(undefined, credential);
    expect(await authenticateRepositoryApp(jwt, scope, fetchImpl as typeof fetch)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it.each([
    '',
    'ghs_bad token',
    'ghs_bad\r\nheader',
    'ghs_bad\0token',
    'ghs_bad\n',
    'ghs_bad\r\n',
    null,
  ])('denies unsafe minted bearer value %s', async (credential) => {
    const fetchImpl = transport(undefined, credential);
    expect(await authenticateRepositoryApp(jwt, scope, fetchImpl as typeof fetch)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it.each(['caller', 'installation', 'suspended', 'denied', 'repository'])(
    'denies %s',
    async (failure) => {
      expect(await authenticateRepositoryApp(jwt, scope, transport(failure) as typeof fetch)).toBe(
        false,
      );
    },
  );
  it.each([
    undefined,
    'Bearer ghp_human',
    'Bearer ghs_installation',
    'Bearer github_pat_human',
    'Basic secret',
  ])('rejects non-App credentials without network access', async (token) => {
    const fetchImpl = transport();
    expect(await authenticateRepositoryApp(token, scope, fetchImpl as typeof fetch)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('bounds authentication responses and refuses redirects', async () => {
    await expect(
      authenticateRepositoryApp(
        jwt,
        scope,
        vi.fn(async () => new Response('x'.repeat(65537))) as typeof fetch,
      ),
    ).rejects.toThrow('invalid_reviewer_identity');
    await expect(
      authenticateRepositoryApp(
        jwt,
        scope,
        vi.fn(async () => new Response('', { status: 302 })) as typeof fetch,
      ),
    ).rejects.toThrow('reviewer_authentication_unavailable');
  });
});

describe('publisher startup recovery', () => {
  it('holds interrupted prefixes, preserves terminals and makes repeated recovery inert', async () => {
    const client = new PGlite();
    try {
      await client.exec(
        await readFile(
          new URL('../migrations/0003_review_controller_publisher_journal.sql', import.meta.url),
          'utf8',
        ),
      );
      const journal = new PostgresPublisherJournal(
        drizzle(client, { schema: reviewControllerSchema }) as unknown as ReviewControllerDatabase,
      );
      const stages = ['prepared', 'tree', 'commit', 'branch', 'draft', 'complete', 'held'] as const;
      const rows: PublisherRecord[] = [];
      for (const [index, target] of stages.entries()) {
        let row: PublisherRecord = { ...prepared, submissionKey: String(index + 1).repeat(64) };
        await journal.begin(row);
        if (target === 'held') {
          const next = { ...row, stage: 'held' as const, errorCode: 'publisher_transport_failed' };
          await journal.advance(row, next);
          row = next;
        } else
          for (const stage of stages.slice(1, stages.indexOf(target) + 1)) {
            const next = {
              ...row,
              stage,
              treeSha: 'd'.repeat(40),
              ...(stage !== 'tree' ? { commitSha: 'e'.repeat(40) } : {}),
              ...(['draft', 'complete'].includes(stage) ? { pullRequest: 7 } : {}),
            };
            await journal.advance(row, next);
            row = next;
          }
        rows.push(row);
      }
      expect(await journal.recoverInterrupted()).toBe(5);
      for (const row of rows) {
        const recovered = (await journal.begin({ ...prepared, submissionKey: row.submissionKey }))
          .record;
        expect(recovered).toEqual(
          ['held', 'complete'].includes(row.stage)
            ? row
            : {
                ...row,
                stage: 'held',
                errorCode: 'publisher_execution_interrupted',
              },
        );
      }
      expect(await journal.recoverInterrupted()).toBe(0);
    } finally {
      await client.close();
    }
  });
});

describe('publisher runtime authority', () => {
  const env = {
    HOME: '/var/lib/revealfleet/publisher',
    NODE_ENV: 'production',
    PATH: '/usr/local/bin:/usr/bin',
  };
  const identity = { uid: 1001, gid: 1001, groups: [1001], cwd: '/app' };
  it('rejects ambient human/controller/reviewer/vault authority and shared process identity', () => {
    expect(() => assertPublisherEnvironment(env, identity)).not.toThrow();
    for (const name of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GITHUB_APP_PRIVATE_KEY',
      'DATABASE_URL',
      'REVIEW_RECEIPT_PRIVATE_KEY',
      'OPENAI_API_KEY',
      'REVVAULT_IDENTITY',
      'REVVAULT_STORE',
      'SSH_AUTH_SOCK',
      'NODE_OPTIONS',
      'LD_PRELOAD',
    ])
      expect(() =>
        assertPublisherEnvironment({ ...env, [name]: 'synthetic-denied' }, identity),
      ).toThrow('publisher_runtime_authority_denied');
    for (const invalid of [
      { ...identity, uid: 1000 },
      { ...identity, uid: 0 },
      { ...identity, gid: 1000 },
      { ...identity, groups: [1001, 1000] },
      { ...identity, cwd: '/home/operator' },
    ])
      expect(() => assertPublisherEnvironment(env, invalid)).toThrow(
        'publisher_runtime_authority_denied',
      );
    expect(() =>
      assertPublisherEnvironment({ ...env, HOME: '/home/operator' }, identity),
    ).toThrow();
  });
  const policy = {
    version: 1,
    appId: 40,
    installationId: 50,
    repositoryId: 30,
    repositoryFullName: 'synthetic/repository',
    publisher: {
      controllerAppId: 10,
      reviewerAppId: 11,
      botId: 60,
      botLogin: 'synthetic-publisher[bot]',
      baseBranch: 'test',
    },
    submitter: { ...scope, appId: 12 },
    acceptedRuntimeSha256: 'f'.repeat(64),
  };
  it('requires immutable distinct identity, repository scope and accepted runtime hash', () => {
    const accepted = parsePublisherRuntimePolicy(policy);
    expect(Object.isFrozen(accepted)).toBe(true);
    expect(Object.isFrozen(accepted.submitter)).toBe(true);
    for (const value of [
      null,
      { ...policy, acceptedRuntimeSha256: '' },
      { ...policy, appId: 10 },
      { ...policy, submitter: { ...scope, appId: 40 } },
      { ...policy, submitter: { ...scope, appId: 10 } },
      { ...policy, submitter: { ...scope, appId: 11 } },
      { ...policy, submitter: { ...scope, repositoryId: 99 } },
      { ...policy, credential: 'synthetic' },
    ])
      expect(() => parsePublisherRuntimePolicy(value)).toThrow('publisher_runtime_unconfigured');
  });
});
