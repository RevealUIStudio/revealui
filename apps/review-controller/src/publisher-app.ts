import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { publisherErrorCode } from './publisher.js';
import type { PublisherRecord } from './publisher-journal.js';
import {
  PublisherError,
  type PublisherManifest,
  parsePublisherManifest,
} from './publisher-manifest.js';
import { authenticateRepositoryApp } from './review-evidence.js';
import { MAX_REVIEW_CONTENT_BYTES } from './review-limits.js';

// Base64 plus bounded per-file metadata; decoded byte bounds remain in the parser.
export const MAX_PUBLISHER_INTAKE_BYTES =
  Math.ceil(MAX_REVIEW_CONTENT_BYTES / 3) * 4 + 2 * 1024 * 1024;
export interface PublisherIntakeScope {
  appId: number;
  installationId: number;
  repositoryId: number;
  repositoryFullName: string;
}

/** Independent executable only. The controller never mounts this endpoint. */
export function createPublisherApp(input: {
  scope: PublisherIntakeScope;
  publish: (value: unknown) => Promise<PublisherRecord>;
  ready: () => Promise<void>;
  authenticate?: (token: string | undefined, scope: PublisherIntakeScope) => Promise<boolean>;
}): Hono {
  // Do not retain mutable caller configuration as authority.
  const scope = Object.freeze({ ...input.scope });
  if (
    !(
      [scope.appId, scope.installationId, scope.repositoryId].every(
        (id) => Number.isSafeInteger(id) && id > 0,
      ) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repositoryFullName)
    )
  )
    throw new PublisherError('publisher_invalid_intake_scope');
  const app = new Hono();
  let busy = false;
  app.get('/health/live', (c) => c.json({ ok: true, service: 'revealfleet-publisher' }));
  app.get('/health/ready', async (c) => {
    try {
      await input.ready();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  app.use('/publish/*', async (c, next) => {
    if (busy) return c.json({ error: 'publisher_busy' }, 503);
    busy = true;
    try {
      await input.ready();
      if (
        !(await (input.authenticate ?? authenticateRepositoryApp)(
          c.req.header('authorization'),
          scope,
        ))
      )
        return c.json({ error: 'publisher_caller_denied' }, 401);
      return await next();
    } catch {
      return c.json({ error: 'publisher_intake_unavailable' }, 503);
    } finally {
      busy = false;
    }
  });
  app.post('/publish/submit', bodyLimit({ maxSize: MAX_PUBLISHER_INTAKE_BYTES }), async (c) => {
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      return c.json({ error: 'publisher_invalid_manifest' }, 415);
    let manifest: PublisherManifest;
    try {
      manifest = parsePublisherManifest(await c.req.json());
    } catch {
      return c.json({ error: 'publisher_invalid_manifest' }, 400);
    }
    if (
      manifest.repositoryId !== scope.repositoryId ||
      manifest.repositoryFullName !== scope.repositoryFullName
    )
      return c.json({ error: 'publisher_repository_changed' }, 403);
    try {
      return c.json(await input.publish(manifest), 200);
    } catch (error) {
      const code = publisherErrorCode(error);
      return c.json(
        { error: code },
        [
          'publisher_submission_conflict',
          'publisher_submission_in_progress',
          'publisher_execution_interrupted',
          'publisher_stale_base',
          'publisher_ref_changed',
        ].includes(code)
          ? 409
          : 503,
      );
    }
  });
  return app;
}
