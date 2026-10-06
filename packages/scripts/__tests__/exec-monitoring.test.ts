/**
 * Exec Monitoring Integration Tests
 */

import { getProcessStats, processRegistry } from '@revealui/core/monitoring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execCommand, execParallel } from '../exec.js';

describe('Exec Monitoring Integration', () => {
  beforeEach(() => {
    processRegistry.clear();
  });

  afterEach(() => {
    processRegistry.clear();
  });

  it('bounds command fanout, retains ordered failures, and executes queued commands', async () => {
    let peak = 0;
    const observer = setInterval(() => {
      peak = Math.max(
        peak,
        processRegistry.getAll().filter((process) => process.status === 'running').length,
      );
    }, 5);
    try {
      const result = await execParallel(
        [0, 1, 2, 3, 4].map((index) => [
          process.execPath,
          ['-e', `setTimeout(() => { process.exitCode = ${index}; }, 100)`],
        ]),
        { capture: true },
      );
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(2);
      expect(result.success).toBe(false);
      expect(result.results[0]?.success, JSON.stringify(result.results)).toBe(true);
      expect(result.results.map((entry) => entry.exitCode)).toEqual([0, 1, 2, 3, 4]);
      expect(result.results.map((entry) => entry.success)).toEqual([
        true,
        false,
        false,
        false,
        false,
      ]);
      expect(result.durationsMs.every((duration) => duration > 0)).toBe(true);
    } finally {
      clearInterval(observer);
    }
  });

  it('rejects invalid batch limits before launching commands and accepts empty batches', async () => {
    for (const concurrency of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(execParallel([['echo', ['never']]], { concurrency })).rejects.toThrow(
        'concurrency',
      );
    }
    expect(getProcessStats().total).toBe(0);
    expect(await execParallel([])).toEqual({ success: true, results: [], durationsMs: [] });
  });

  it('should register process on spawn', async () => {
    const initialStats = getProcessStats();
    const initialTotal = initialStats.total;

    // Execute a simple command
    const promise = execCommand('echo', ['test'], { capture: true });

    // Give it a moment to spawn
    await new Promise((resolve) => setTimeout(resolve, 100));

    const afterSpawnStats = getProcessStats();

    // Should have registered the process
    expect(afterSpawnStats.total).toBeGreaterThan(initialTotal);

    await promise;
  });

  it('should update process status on completion', async () => {
    // Execute a simple successful command
    const result = await execCommand('echo', ['test'], { capture: true });

    expect(result.success).toBe(true);

    // Check process registry
    const stats = getProcessStats();
    expect(stats.completed).toBeGreaterThan(0);
  });

  it('should update process status on failure', async () => {
    // Execute a command that will fail
    const result = await execCommand('false', [], { capture: true });

    expect(result.success).toBe(false);

    // Check process registry
    const stats = getProcessStats();
    expect(stats.failed).toBeGreaterThan(0);
  });

  it('should track process metadata', async () => {
    const metadata = { testId: 'test-123', type: 'integration' };

    await execCommand('echo', ['test'], {
      capture: true,
      metadata,
    });

    // Find the process with our metadata
    const allProcesses = processRegistry.getAll();
    const testProcess = allProcesses.find((p) => p.metadata?.testId === 'test-123');

    expect(testProcess).toBeDefined();
    expect(testProcess?.metadata?.type).toBe('integration');
  });

  it('should handle timeout gracefully', async () => {
    // Execute a command that will timeout (sleep longer than timeout)
    const result = await execCommand('sleep', ['10'], {
      capture: true,
      timeout: 100, // 100ms timeout
    });

    expect(result.success).toBe(false);
  });

  it('should track multiple processes', async () => {
    const initialStats = getProcessStats();

    // Execute multiple commands in parallel
    await Promise.all([
      execCommand('echo', ['test1'], { capture: true }),
      execCommand('echo', ['test2'], { capture: true }),
      execCommand('echo', ['test3'], { capture: true }),
    ]);

    const finalStats = getProcessStats();

    // Should have tracked all processes
    expect(finalStats.total).toBeGreaterThan(initialStats.total);
  });

  it('should track processes by source', async () => {
    await execCommand('echo', ['test'], { capture: true });

    const stats = getProcessStats();

    // Should have exec processes
    expect(stats.bySource.exec).toBeGreaterThan(0);
  });

  it('should calculate spawn rate', async () => {
    // Clear registry
    processRegistry.clear();

    // Spawn several processes
    await Promise.all([
      execCommand('echo', ['1'], { capture: true }),
      execCommand('echo', ['2'], { capture: true }),
      execCommand('echo', ['3'], { capture: true }),
    ]);

    const spawnRate = processRegistry.getSpawnRate();

    // Should have calculated a spawn rate
    expect(spawnRate).toBeGreaterThan(0);
  });
});
