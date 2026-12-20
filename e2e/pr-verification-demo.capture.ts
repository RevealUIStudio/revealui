/**
 * Per-PR success demo capture (ANL-94 item 2).
 *
 * Loads public pages of the marketing and admin apps, plus the API docs page,
 * on the servers the E2E Smoke job already starts, and saves a full-page
 * screenshot of each load. Playwright keeps the video and trace of each
 * capture because playwright.pr-verification.config.ts sets video and trace
 * to "on".
 *
 * Advisory only: this file never runs in the default E2E suites, and the CI
 * step that runs it is continue-on-error, so it cannot fail a required check.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

interface CaptureTarget {
  /** Stable file-safe id, also the screenshot name. */
  id: string;
  app: 'marketing' | 'admin' | 'api';
  url: string;
}

const MARKETING = process.env.MARKETING_BASE_URL || 'http://localhost:3000';
const ADMIN = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:4000';
const API = process.env.API_BASE_URL || 'http://localhost:3004';
// CI-only output folder for the advisory PR verification capture; not a turbo task input.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: read only by the CI capture step
const OUT = process.env.PR_VERIFICATION_OUT || 'pr-verification-media';

const TARGETS: CaptureTarget[] = [
  { id: 'marketing-home', app: 'marketing', url: `${MARKETING}/` },
  { id: 'admin-login', app: 'admin', url: `${ADMIN}/login` },
  { id: 'api-docs', app: 'api', url: `${API}/docs` },
];

interface CaptureRecord {
  id: string;
  app: string;
  /** Path only; hosts and query strings are not recorded. */
  path: string;
  status: number | null;
  ok: boolean;
  screenshot: string | null;
}

const records: CaptureRecord[] = [];

function pathOnly(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '/';
  }
}

function relOut(file: string): string {
  return path.relative(OUT, file).split(path.sep).join('/');
}

test.describe('PR verification success demo', () => {
  for (const target of TARGETS) {
    test(`success demo: ${target.id}`, async ({ page }, testInfo) => {
      const record: CaptureRecord = {
        id: target.id,
        app: target.app,
        path: pathOnly(target.url),
        status: null,
        ok: false,
        screenshot: null,
      };
      records.push(record);

      const response = await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      record.status = response === null ? null : response.status();
      await page.waitForLoadState('load').catch(() => undefined);

      const shotsDir = path.join(OUT, 'screenshots');
      await mkdir(shotsDir, { recursive: true });
      const shot = path.join(shotsDir, `${target.id}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      record.screenshot = relOut(shot);

      // The video path is only final after the context closes, so it is not
      // recorded here; the packer finds each video.webm by walking the folder.
      await testInfo.attach(`${target.id}-screenshot`, { path: shot, contentType: 'image/png' });

      expect(record.status ?? 599, `${target.id} responded ${String(record.status)}`).toBeLessThan(
        500,
      );
      record.ok = true;
    });
  }

  test.afterAll(async () => {
    await mkdir(OUT, { recursive: true });
    const body = { schema: 'revealui.pr-verification-captures.v1', captures: records };
    await writeFile(path.join(OUT, 'captures.json'), `${JSON.stringify(body, null, 2)}\n`);
  });
});
