#!/usr/bin/env tsx

/**
 * Render the public reconciliation alert body from the check summary.
 *
 * Reads the JSON written by check-unreconciled.ts. If that JSON still contains
 * raw rows, they are summarized here and are not copied into the issue body.
 */

import { readFileSync } from 'node:fs';
import { renderUnreconciledIssueBody, summaryFromPayload } from './unreconciled-alert-summary.js';

const inputPath = process.argv[2];
if (!inputPath) {
  console.error('usage: render-unreconciled-issue.ts <summary.json>');
  process.exit(2);
}

let payload: unknown;
try {
  payload = JSON.parse(readFileSync(inputPath, 'utf8'));
} catch {
  console.error('Could not read reconciliation summary');
  process.exit(2);
}

try {
  const summary = summaryFromPayload(payload);
  process.stdout.write(renderUnreconciledIssueBody(summary));
} catch {
  console.error('Could not render reconciliation summary');
  process.exit(2);
}
