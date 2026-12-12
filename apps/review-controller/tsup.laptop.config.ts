import { defineConfig } from 'tsup';

// The laptop reviewer command line: one self contained file, no network at
// build time, no dependency on the hosted controller entry. It is built beside
// the hosted bundle, so it never cleans dist.
export default defineConfig({
  entry: { cli: 'src/local/cli.ts' },
  outDir: 'dist/laptop',
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  clean: false,
  sourcemap: false,
});
