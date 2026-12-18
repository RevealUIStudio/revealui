import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node26',
  noExternal: [/^@revealui\//, /^@hono\//, 'hono', 'zod'],
  external: ['pg'],
  clean: true,
  sourcemap: false,
});
