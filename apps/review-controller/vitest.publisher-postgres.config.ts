import { createVitestConfig } from '@revealui/dev/vitest';

export default createVitestConfig({
  include: ['src/publisher-runtime.postgres.spec.ts'],
  hookTimeout: 30_000,
  testTimeout: 30_000,
});
