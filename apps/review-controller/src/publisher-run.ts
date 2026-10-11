import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { serve } from '@hono/node-server';
import { openPublisherDatabase } from '@revealui/db/review-controller';
import { GitHubAppClient } from './github-app.js';
import { IsolatedAppPublisher } from './publisher.js';
import { createPublisherApp } from './publisher-app.js';
import { PostgresPublisherJournal } from './publisher-journal.js';
import { loadPublisherRuntimePolicy } from './publisher-runtime.js';

async function boot(): Promise<void> {
  const policy = loadPublisherRuntimePolicy();
  const privateKey = process.env.REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY?.trim();
  const connectionString = process.env.REVEALFLEET_PUBLISHER_DATABASE_URL?.trim();
  const port = Number(process.env.PORT ?? '8081');
  if (!(privateKey && connectionString && Number.isSafeInteger(port)) || port <= 0 || port > 65535)
    throw new Error('publisher_runtime_unconfigured');
  // The runtime cannot connect to a controller database, even before SQL preflight.
  const url = new URL(connectionString);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    decodeURIComponent(url.username) !== 'revealfleet-publisher' ||
    decodeURIComponent(url.pathname) !== '/revealfleet-publisher'
  )
    throw new Error('publisher_database_authority_denied');
  let available = true;
  let stop: (() => void) | undefined;
  const database = await openPublisherDatabase(connectionString, () => {
    available = false;
    stop?.();
  });
  try {
    const journal = new PostgresPublisherJournal(database.db);
    await journal.ready();
    await journal.recoverInterrupted();
    if (!available) throw new Error('publisher_database_unavailable');
    const client = new GitHubAppClient({ ...policy, privateKey, role: 'publisher' });
    const ready = async () => {
      if (!available) throw new Error('publisher_database_unavailable');
      await journal.ready();
    };
    const publisher = new IsolatedAppPublisher(client, journal, Date.now, randomUUID, ready);
    const app = createPublisherApp({
      scope: policy.submitter,
      ready,
      publish: (value) => publisher.publish(value),
    });
    const server = serve({ fetch: app.fetch, port, createServer });
    // Bound slow body uploads independently of the longer publication deadline.
    if ('requestTimeout' in server) server.requestTimeout = 30_000;
    if ('headersTimeout' in server) server.headersTimeout = 15_000;
    const closed = new Promise<void>((resolve) => server.once('close', resolve));
    stop = () => {
      available = false;
      server.close();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await closed;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally {
    await database.close();
  }
}

boot().catch(() => {
  // Driver/parser exceptions may contain URLs or credential material.
  process.stderr.write('revealfleet-publisher startup denied\n');
  process.exitCode = 1;
});
