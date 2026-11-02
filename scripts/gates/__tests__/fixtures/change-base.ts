import { resolveChangeBase } from '../../ci-gate.js';

const directory = process.argv[2];
if (!directory) throw new Error('Synthetic repository required');
try {
  console.log(await resolveChangeBase(directory));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Comparison failed');
  process.exitCode = 1;
}
