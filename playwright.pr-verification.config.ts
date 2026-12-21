/**
 * Playwright config for the per-PR success demo capture (ANL-94 item 2).
 *
 * Records a video and an end-state screenshot for PASSING page loads of the
 * marketing and admin apps and the API docs page, so a UI or behavior pull
 * request carries success evidence, not only failure artifacts. The default
 * Playwright config keeps trace on first retry, screenshot only on failure
 * and video retain-on-failure; this config does not change it.
 *
 * Only run by the E2E Smoke job in .github/workflows/ci.yml, after the smoke
 * tests, while the smoke servers are still up:
 *   PR_VERIFICATION_OUT=pr-verification-media \
 *     pnpm exec playwright test --config=playwright.pr-verification.config.ts
 *
 * The capture file name ends in .capture.ts, not .e2e.ts, so the default
 * config never picks it up (its testMatch only takes .e2e.ts files).
 */

import { defineConfig, devices } from '@playwright/test';

// CI-only output folder for the advisory PR verification capture; not a turbo task input.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: read only by the CI capture step
const outDir = process.env.PR_VERIFICATION_OUT || 'pr-verification-media';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/pr-verification-demo.capture.ts',

  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,

  reporter: [['list'], ['json', { outputFile: `${outDir}/demo-results.json` }]],

  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:4000',
    // Success evidence: keep the video and trace of every capture.
    video: 'on',
    trace: 'on',
    screenshot: 'off',
    actionTimeout: 10000,
    navigationTimeout: 30000,
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  // No globalSetup and no webServer: the CI job starts the servers itself.
  outputDir: `${outDir}/test-results`,
  timeout: 60000,
  expect: { timeout: 10000 },
});
