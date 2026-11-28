import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

interface LockPayload {
  pid: number;
  lockId: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export class RewindLockTimeoutError extends Error {
  constructor(lockPath: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for workspace lock: ${lockPath}`);
    this.name = 'RewindLockTimeoutError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLockPayload(lockPath: string): Promise<LockPayload | null> {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    return JSON.parse(raw) as LockPayload;
  } catch {
    return null;
  }
}

/**
 * Acquires an advisory cross-process file lock using exclusive file creation (`wx`).
 * Maintains ownership via a unique `lockId` and an active heartbeat so long-running
 * operations do not lose their lock, while bounding wait time and recovering stale locks.
 */
export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryIntervalMs = options.retryIntervalMs ?? 25;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? Math.max(500, Math.floor(staleMs / 3));

  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const lockId = randomUUID();

  while (true) {
    try {
      const nowIso = new Date().toISOString();
      const payload: LockPayload = {
        pid: process.pid,
        lockId,
        acquiredAt: nowIso,
        heartbeatAt: nowIso,
      };
      const handle = await fs.open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify(payload), 'utf8');
      } finally {
        await handle.close();
      }

      let released = false;
      const heartbeatTimer = setInterval(() => {
        if (released) return;
        void (async () => {
          const current = await readLockPayload(lockPath);
          if (current?.lockId === lockId) {
            const now = new Date();
            await fs.utimes(lockPath, now, now).catch(() => undefined);
          }
        })();
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      return async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeatTimer);
        const current = await readLockPayload(lockPath);
        // Never unlink another process's lock if ownership changed.
        if (!current || current.lockId === lockId) {
          await fs.rm(lockPath, { force: true }).catch(() => undefined);
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && !(process.platform === 'win32' && code === 'EPERM')) {
        throw error;
      }

      const stat = await fs.stat(lockPath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > staleMs) {
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }

      if (Date.now() >= deadline) {
        throw new RewindLockTimeoutError(lockPath, timeoutMs);
      }

      const jitter = Math.floor(Math.random() * 15);
      await sleep(retryIntervalMs + jitter);
    }
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const release = await acquireFileLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await release();
  }
}
