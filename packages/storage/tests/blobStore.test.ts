import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContentAddressedStore } from '../src/blobStore.js';
import { readJsonFile, writeJsonAtomic } from '../src/jsonStore.js';
import { acquireFileLock, RewindLockTimeoutError, withFileLock } from '../src/lock.js';

describe('ContentAddressedStore, JsonStore & FileLock', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-storage-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('stores and deduplicates identical content by SHA-256', async () => {
    const store = new ContentAddressedStore(tempDir);
    const payload = Buffer.from('hello rewind content-addressed storage');

    const first = await store.putBuffer(payload);
    expect(first.deduplicated).toBe(false);
    expect(first.size).toBe(payload.length);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = await store.putBuffer(payload);
    expect(second.deduplicated).toBe(true);
    expect(second.sha256).toBe(first.sha256);

    const stats = await store.getStats();
    expect(stats.blobCount).toBe(1);
    expect(stats.totalBytes).toBe(payload.length);

    const retrieved = await store.getBlob(first.sha256);
    expect(retrieved.equals(payload)).toBe(true);
  });

  it('writes and reads JSON atomically', async () => {
    const filePath = path.join(tempDir, 'nested', 'state.json');
    const missing = await readJsonFile(filePath);
    expect(missing).toBeNull();

    await writeJsonAtomic(filePath, { ok: true, count: 42 });
    const loaded = await readJsonFile<{ ok: boolean; count: number }>(filePath);
    expect(loaded).toEqual({ ok: true, count: 42 });
  });

  it('enforces bounded lock waiting and releases lock on completion', async () => {
    const lockPath = path.join(tempDir, 'test.lock');
    const release = await acquireFileLock(lockPath, { timeoutMs: 500 });

    await expect(
      acquireFileLock(lockPath, { timeoutMs: 120, retryIntervalMs: 20 }),
    ).rejects.toBeInstanceOf(RewindLockTimeoutError);

    await release();

    const value = await withFileLock(lockPath, async () => 'acquired', { timeoutMs: 500 });
    expect(value).toBe('acquired');
  });

  it('maintains lock ownership via heartbeat beyond staleMs and never releases another lock', async () => {
    const lockPath = path.join(tempDir, 'heartbeat.lock');
    const releaseFirst = await acquireFileLock(lockPath, {
      staleMs: 120,
      heartbeatIntervalMs: 40,
      timeoutMs: 500,
    });

    // Wait longer than staleMs; heartbeat should keep the lock alive so second acquire times out
    await new Promise((r) => setTimeout(r, 180));
    await expect(
      acquireFileLock(lockPath, { staleMs: 120, timeoutMs: 100, retryIntervalMs: 20 }),
    ).rejects.toBeInstanceOf(RewindLockTimeoutError);

    await releaseFirst();

    // Verify a released lock cannot unlink a subsequently acquired lock
    const releaseSecond = await acquireFileLock(lockPath, { timeoutMs: 500 });
    await releaseFirst();
    const stillExists = await fs
      .stat(lockPath)
      .then(() => true)
      .catch(() => false);
    expect(stillExists).toBe(true);
    await releaseSecond();
  });
});
