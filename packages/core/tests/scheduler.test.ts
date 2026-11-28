import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RewindEngine } from '../src/engine.js';
import { CheckpointScheduler, generateDeterministicLabel } from '../src/scheduler.js';

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('CheckpointScheduler & Deterministic Labels', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-sched-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('generates deterministic labels from changed files', () => {
    expect(generateDeterministicLabel([{ relativePath: 'src/auth.ts', kind: 'create' }])).toBe(
      'Added src/auth.ts',
    );
    expect(
      generateDeterministicLabel([
        { relativePath: 'a.ts', kind: 'change' },
        { relativePath: 'b.ts', kind: 'change' },
        { relativePath: 'c.ts', kind: 'create' },
      ]),
    ).toBe('Updated 3 files');
    expect(
      generateDeterministicLabel([
        { relativePath: 'x.ts', kind: 'delete' },
        { relativePath: 'y.ts', kind: 'delete' },
      ]),
    ).toBe('Deleted 2 files');
    expect(
      generateDeterministicLabel([{ relativePath: 'package.json', kind: 'change' }]),
    ).toBe('Updated dependency manifests');
    expect(
      generateDeterministicLabel([
        { relativePath: 'db/migrations/001_init.sql', kind: 'change' },
      ]),
    ).toBe('Modified database migration files');
  });

  it('groups debounced changes and suppresses duplicate checkpoints when content is unchanged', async () => {
    const engine = new RewindEngine({ storageRoot });
    await engine.initializeWorkspace(workspaceDir);

    const captured: string[] = [];
    let flushCount = 0;
    const scheduler = new CheckpointScheduler({
      quietPeriodMs: 120,
      maxDirtyIntervalMs: 500,
      onCapture: async (label) => {
        flushCount += 1;
        const cp = await engine.createCheckpointIfChanged(workspaceDir, {
          kind: 'minor',
          trigger: 'auto',
          label,
        });
        if (cp) captured.push(cp.label);
        return cp;
      },
    });

    // Excluded files should not trigger anything
    scheduler.notifyChange('.env', 'change');
    scheduler.notifyChange('node_modules/foo/index.js', 'change');
    expect(scheduler.getState().pendingCount).toBe(0);

    // Touching a.ts without changing content -> flush runs, duplicate suppressed
    scheduler.notifyChange('a.ts', 'change');
    await waitFor(() => flushCount === 1 && !scheduler.getState().isCapturing);
    expect(captured).toHaveLength(0);

    // Actual content change across 2 files -> grouped into 1 checkpoint
    await fs.writeFile(path.join(workspaceDir, 'a.ts'), 'export const a = 2;\n', 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'b.ts'), 'export const b = 1;\n', 'utf8');
    scheduler.notifyChange('a.ts', 'change');
    scheduler.notifyChange('b.ts', 'create');
    await waitFor(() => captured.length === 1);

    expect(captured).toEqual(['Updated 2 files']);
    scheduler.dispose();
  });

  it('respects maxDirtyInterval, pause/resume, restore suspension, and changes during capture', async () => {
    let captureCount = 0;
    let releaseCapture!: () => void;

    const scheduler = new CheckpointScheduler({
      quietPeriodMs: 120,
      maxDirtyIntervalMs: 250,
      onCapture: async () => {
        captureCount += 1;
        if (captureCount === 1) {
          await new Promise<void>((resolve) => {
            releaseCapture = resolve;
          });
        }
        return null;
      },
    });

    // Pause prevents capture
    scheduler.pause();
    scheduler.notifyChange('x.ts', 'change');
    await new Promise((r) => setTimeout(r, 200));
    expect(captureCount).toBe(0);

    // Resume allows new changes to be captured
    scheduler.resume();
    scheduler.notifyChange('x.ts', 'change');
    await waitFor(() => captureCount === 1);

    // Change arriving during active capture is queued for next cycle
    scheduler.notifyChange('y.ts', 'create');
    releaseCapture();
    await waitFor(() => captureCount === 2);

    // Suspend for restore drops restoration-triggered events
    scheduler.suspendForRestore();
    scheduler.notifyChange('z.ts', 'change');
    expect(scheduler.getState().pendingCount).toBe(0);
    scheduler.resumeAfterRestore();
    await new Promise((r) => setTimeout(r, 200));
    expect(captureCount).toBe(2);

    scheduler.dispose();
  });
});
