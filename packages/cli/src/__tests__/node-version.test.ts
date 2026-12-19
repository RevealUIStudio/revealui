import { afterEach, describe, expect, it, vi } from 'vitest';

// Mock the logger to prevent console output
vi.mock('@revealui/setup/utils', () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    header: vi.fn(),
    divider: vi.fn(),
  }),
}));

import { validateNodeVersion } from '../validators/node-version.js';

describe('validateNodeVersion', () => {
  const originalVersion = process.version;

  afterEach(() => {
    Object.defineProperty(process, 'version', { value: originalVersion, writable: true });
  });

  it('returns true for exact required version (v26.15.1)', () => {
    Object.defineProperty(process, 'version', { value: 'v26.15.1', writable: true });
    expect(validateNodeVersion()).toBe(true);
  });

  it('returns true for higher minor version (v26.16.0)', () => {
    Object.defineProperty(process, 'version', { value: 'v26.16.0', writable: true });
    expect(validateNodeVersion()).toBe(true);
  });

  it('returns true for higher major version (v27.0.0)', () => {
    Object.defineProperty(process, 'version', { value: 'v27.0.0', writable: true });
    expect(validateNodeVersion()).toBe(true);
  });

  it('returns false for lower patch version (v26.15.0)', () => {
    Object.defineProperty(process, 'version', { value: 'v26.15.0', writable: true });
    expect(validateNodeVersion()).toBe(false);
  });

  it('returns false for lower minor version (v26.14.9)', () => {
    Object.defineProperty(process, 'version', { value: 'v26.14.9', writable: true });
    expect(validateNodeVersion()).toBe(false);
  });

  it('returns false for lower major version (v24.13.0)', () => {
    Object.defineProperty(process, 'version', { value: 'v24.13.0', writable: true });
    expect(validateNodeVersion()).toBe(false);
  });

  it('returns true for higher patch version (v26.15.5)', () => {
    Object.defineProperty(process, 'version', { value: 'v26.15.5', writable: true });
    expect(validateNodeVersion()).toBe(true);
  });
});
