import { createVitestConfig } from '@revealui/dev/vitest';

export default createVitestConfig({
  include: ['src/**/*.test.ts'],
  // Embedded PostgreSQL initializes WASM and applies real migrations. Give those
  // integration fixtures a bounded budget; transport deadlines remain assertions
  // in their individual tests.
  hookTimeout: 30_000,
  testTimeout: 30_000,
});
