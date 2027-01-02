import { generateKeyPairSync } from 'node:crypto';
import { Ed25519AuditRowSigner } from '@revealui/core/security';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => Promise.reject(new Error('relation "audit_log" does not exist')),
      }),
    }),
  };
  return {
    db,
    setTag: vi.fn(),
    captureException: vi.fn(),
  };
});

vi.mock('@sentry/node', () => ({
  withScope: (callback: (scope: { setTag: typeof state.setTag; setExtra: () => void }) => void) =>
    callback({ setTag: state.setTag, setExtra: () => undefined }),
  captureException: state.captureException,
}));

vi.mock('@revealui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db')>()),
  getClient: () => state.db,
}));

vi.mock('@revealui/db/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/db/client')>();
  return {
    ...actual,
    getDatabaseDriverLabel: (db: Parameters<typeof actual.getDatabaseDriverLabel>[0]) =>
      (db as unknown) === state.db ? 'neon-http' : actual.getDatabaseDriverLabel(db),
  };
});

import {
  resetAuditAnchorSweepFailureLatchForTests,
  runAuditAnchorSweep,
} from '../audit-anchor-sweep.js';

describe('audit anchor sweep default database telemetry', () => {
  it('reports the driver of the default database when the caller passes no db', async () => {
    resetAuditAnchorSweepFailureLatchForTests();
    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const result = await runAuditAnchorSweep({
      signer: new Ed25519AuditRowSigner(privateKey, 'kid'),
      recordMeter: false,
      dbRetry: { maxAttempts: 1 },
    });
    expect(result.errors.length).toBe(1);
    expect(state.captureException).toHaveBeenCalledTimes(1);
    expect(state.setTag).toHaveBeenCalledWith('db_driver', 'neon-http');
  });
});
