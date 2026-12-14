import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflowDir = '.github/workflows';
const read = (file: string): string => readFileSync(path.join(repoRoot, file), 'utf8');

const workflowFiles = (): string[] =>
  readdirSync(path.join(repoRoot, workflowDir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();

// Top level `on:` block with comment lines removed, so comments cannot hide or fake a trigger.
const triggerBlock = (src: string): string => {
  const lines = src.split('\n').filter((line) => !/^\s*#/.test(line));
  const start = lines.findIndex((line) => /^on:/.test(line));
  if (start === -1) return '';
  const inline = lines[start].slice('on:'.length).trim();
  const rest: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    rest.push(line);
  }
  return [inline, ...rest].join('\n');
};

describe('copy guard workflows keep the vendor pattern list away from pull request code', () => {
  const guard = read('.github/workflows/copy-guard.yml');
  const vendor = read('.github/workflows/copy-guard-vendor.yml');
  const leaks = read('.github/workflows/check-client-leaks.yml');

  it('keeps copy-guard.yml free of any secret reference', () => {
    expect(guard.includes('secrets')).toBe(false);
    const trigger = triggerBlock(guard);
    expect(trigger).toContain('  pull_request:');
    expect(trigger).toContain('  push:');
  });

  it('gives the vendor secret only to workflows with no pull_request or pull_request_target trigger', () => {
    const users = workflowFiles().filter((file) =>
      read(path.join(workflowDir, file)).includes('VENDOR_NAME_PATTERNS'),
    );
    expect(users).toEqual(['copy-guard-vendor.yml']);
    for (const file of users) {
      const trigger = triggerBlock(read(path.join(workflowDir, file)));
      expect(trigger).not.toBe('');
      expect(/\bpull_request(_target)?\b/.test(trigger)).toBe(false);
      expect(trigger.trim()).toBe('push:\n    branches: [test, main]');
    }
  });

  it('keeps the push-gated vendor secret expression in the push-only vendor workflow', () => {
    expect(vendor.split('secrets.').length - 1).toBe(1);
    expect(vendor).toContain(
      [
        'VENDOR_NAME_PATTERNS: $',
        "{{ github.event_name == 'push' && secrets.VENDOR_NAME_PATTERNS || '' }}",
      ].join(''),
    );
    expect(/\bpull_request(_target)?\b/.test(triggerBlock(vendor))).toBe(false);
  });

  it('runs the checker from the base commit on pull requests and the pushed commit on pushes', () => {
    expect(guard).toContain(
      ['ref: $', '{{ github.event.pull_request.base.sha || github.sha }}'].join(''),
    );
    expect(vendor).toContain(['ref: $', '{{ github.sha }}'].join(''));
    expect(guard).toContain('sparse-checkout: |\n            scripts/copy-guard');
    expect(vendor).toContain('sparse-checkout: |\n            scripts/copy-guard');
  });

  it('never names the client pattern secret outside the leak scan workflows', () => {
    expect(guard.includes('CLIENT_LEAK_PATTERNS')).toBe(false);
    expect(vendor.includes('CLIENT_LEAK_PATTERNS')).toBe(false);
  });

  it('keeps the dash and price job and skips while the checker is not on the base', () => {
    expect(guard).toContain('  dash-and-price:');
    expect(guard.includes('vendor-names:')).toBe(false);
    expect(guard).toContain('scripts/copy-guard is not on the base commit yet');
  });

  it('keeps the client leak scan push-only and scans pushed commit messages with the one secret reference', () => {
    expect(/\bpull_request(_target)?\b/.test(triggerBlock(leaks))).toBe(false);
    expect(leaks.split('secrets.').length - 1).toBe(1);
    expect(leaks).toContain('scripts/copy-guard/copy_guard.py --repo scan-tree --checks client');
    expect(leaks).toContain('scripts/copy-guard is not on the trusted commit yet');
    expect(leaks).toContain(
      'sparse-checkout: |\n            scripts/check-client-leaks.sh\n            scripts/copy-guard',
    );
  });
});
