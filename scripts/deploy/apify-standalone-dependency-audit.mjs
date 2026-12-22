import { execFileSync } from 'node:child_process';

export function auditStandaloneProductionDependencies(outDir, run = execFileSync) {
  run('pnpm', ['audit', '--prod', '--audit-level=low'], {
    cwd: outDir,
    stdio: 'inherit',
  });
}
