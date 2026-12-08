import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file: string): string => readFileSync(path.join(repoRoot, file), 'utf8');

describe('copy guard workflow keeps the vendor pattern list away from pull request code', () => {
  const guard = read('.github/workflows/copy-guard.yml');
  const leaks = read('.github/workflows/check-client-leaks.yml');

  it('gives the vendor secret to a push-only job through one push-gated expression', () => {
    expect(guard.split('secrets.').length - 1).toBe(1);
    expect(guard).toContain(
      [
        'VENDOR_NAME_PATTERNS: $',
        "{{ github.event_name == 'push' && secrets.VENDOR_NAME_PATTERNS || '' }}",
      ].join(''),
    );
    expect(guard).toContain("if: github.event_name == 'push'");
    expect(guard.includes('pull_request_target')).toBe(false);
  });

  it('runs the checker from the base commit on pull requests and the pushed commit on pushes', () => {
    expect(guard).toContain(
      ['ref: $', '{{ github.event.pull_request.base.sha || github.sha }}'].join(''),
    );
    expect(guard).toContain(['ref: $', '{{ github.sha }}'].join(''));
    expect(guard).toContain('sparse-checkout: |\n            scripts/copy-guard');
  });

  it('never names the client pattern secret outside the leak scan workflows', () => {
    expect(guard.includes('CLIENT_LEAK_PATTERNS')).toBe(false);
  });

  it('keeps the dash and price job free of secrets and skips while the checker is not on the base', () => {
    const job = guard.slice(guard.indexOf('  dash-and-price:'), guard.indexOf('  vendor-names:'));
    expect(job.includes('secrets.')).toBe(false);
    expect(job).toContain('scripts/copy-guard is not on the base commit yet');
  });

  it('scans pushed commit messages inside the existing client leak step with the one secret reference', () => {
    expect(leaks.split('secrets.').length - 1).toBe(1);
    expect(leaks).toContain('scripts/copy-guard/copy_guard.py --repo scan-tree --checks client');
    expect(leaks).toContain('scripts/copy-guard is not on the trusted commit yet');
    expect(leaks).toContain(
      'sparse-checkout: |\n            scripts/check-client-leaks.sh\n            scripts/copy-guard',
    );
  });
});
