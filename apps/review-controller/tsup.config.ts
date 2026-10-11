import { defineConfig } from 'tsup';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/review-library.ts',
    'src/publisher-library.ts',
    'src/publisher-run.ts',
  ],
  format: ['esm'],
  splitting: false,
  platform: 'node',
  target: 'node24',
  noExternal: [/^@revealui\//, /^@hono\//, 'hono', 'zod'],
  external: ['pg'],
  clean: true,
  sourcemap: false,
});
