import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RewindEngine } from '../src/engine.js';

async function writeFileRel(root: string, relPath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
}

describe('RewindEngine', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-core-test-'));
    storageRoot = path.join(tempRoot, 'rewind-storage');
    workspaceDir = path.join(tempRoot, 'demo-repo');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('initializes workspace outside the repository and creates an initial checkpoint', async () => {
    await writeFileRel(workspaceDir, 'src/index.ts', 'export const x = 1;\n');
    await writeFileRel(workspaceDir, 'README.md', '# Demo\n');

    const engine = new RewindEngine({ storageRoot });
    expect(await engine.isInitialized(workspaceDir)).toBe(false);

    const initResult = await engine.initializeWorkspace(workspaceDir);
    expect(initResult.alreadyInitialized).toBe(false);
    expect(initResult.workspace.storagePath.startsWith(storageRoot)).toBe(true);
    expect(initResult.workspace.storagePath.startsWith(workspaceDir)).toBe(false);
    expect(initResult.initialCheckpoint).toBeDefined();
    expect(initResult.initialCheckpoint?.kind).toBe('major');
    expect(initResult.initialCheckpoint?.trigger).toBe('init');
    expect(initResult.initialCheckpoint?.summary.fileCount).toBe(2);
    expect(initResult.initialCheckpoint?.status).toBe('complete');

    expect(await engine.isInitialized(workspaceDir)).toBe(true);

    // Calling initialize again is idempotent
    const secondInit = await engine.initializeWorkspace(workspaceDir);
    expect(secondInit.alreadyInitialized).toBe(true);
    expect(secondInit.initialCheckpoint).toBeUndefined();
  });

  it('deduplicates unchanged file content across checkpoints', async () => {
    await writeFileRel(workspaceDir, 'a.txt', 'constant content\n');
    await writeFileRel(workspaceDir, 'b.txt', 'changing v1\n');

    const engine = new RewindEngine({ storageRoot });
    await engine.initializeWorkspace(workspaceDir);
    const statsAfterInit = await engine.getStorageStats(workspaceDir);
    expect(statsAfterInit.blobCount).toBe(2);

    await writeFileRel(workspaceDir, 'b.txt', 'changing v2\n');
    const cp2 = await engine.createCheckpoint(workspaceDir, { label: 'Update b.txt' });
    expect(cp2.summary.deduplicatedCount).toBe(1);

    const statsAfterCp2 = await engine.getStorageStats(workspaceDir);
    expect(statsAfterCp2.blobCount).toBe(3); // a.txt (shared), b.txt v1, b.txt v2
    expect(statsAfterCp2.checkpointCount).toBe(2);
  });

  it('tracks file additions, modifications, and deletions and compares checkpoints', async () => {
    await writeFileRel(workspaceDir, 'keep.txt', 'same\n');
    await writeFileRel(workspaceDir, 'modify.txt', 'v1\n');
    await writeFileRel(workspaceDir, 'delete.txt', 'goodbye\n');

    const engine = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);
    expect(initialCheckpoint).toBeDefined();

    await writeFileRel(workspaceDir, 'modify.txt', 'v2\n');
    await writeFileRel(workspaceDir, 'added.txt', 'hello\n');
    await fs.rm(path.join(workspaceDir, 'delete.txt'));

    const cp2 = await engine.createCheckpoint(workspaceDir, {
      kind: 'minor',
      trigger: 'manual',
      label: 'After edits',
    });

    const diff = await engine.compareCheckpoints(workspaceDir, initialCheckpoint!.id, cp2.id);
    expect(diff.added.map((f) => f.relativePath)).toEqual(['added.txt']);
    expect(diff.modified.map((m) => m.relativePath)).toEqual(['modify.txt']);
    expect(diff.deleted.map((d) => d.relativePath)).toEqual(['delete.txt']);
    expect(diff.unchangedCount).toBe(1);
  });

  it('enforces default exclusions, secret protection, .gitignore rules, and captures eligible untracked files', async () => {
    await writeFileRel(workspaceDir, '.gitignore', '*.log\ntmp/\n');
    await writeFileRel(workspaceDir, 'src/app.ts', 'console.log("app");\n');
    await writeFileRel(workspaceDir, 'untracked-notes.md', 'important local notes\n');
    await writeFileRel(workspaceDir, '.env.example', 'PORT=3000\n');

    // Should all be excluded:
    await writeFileRel(workspaceDir, '.env', 'SECRET=super-secret\n');
    await writeFileRel(workspaceDir, '.env.local', 'API_KEY=123\n');
    await writeFileRel(workspaceDir, 'certs/private.pem', 'PRIVATE KEY\n');
    await writeFileRel(workspaceDir, 'node_modules/pkg/index.js', 'module.exports = {};\n');
    await writeFileRel(workspaceDir, '.git/HEAD', 'ref: refs/heads/main\n');
    await writeFileRel(workspaceDir, '.venv/pyvenv.cfg', 'home = /usr/bin\n');
    await writeFileRel(workspaceDir, 'dist/bundle.js', 'console.log(1);\n');
    await writeFileRel(workspaceDir, 'debug.log', 'some log\n');
    await writeFileRel(workspaceDir, 'tmp/scratch.txt', 'ignored by gitignore\n');

    const engine = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    const capturedPaths = Object.keys(
      initialCheckpoint!.resources[0]!.manifest!.entries,
    ).sort();

    expect(capturedPaths).toEqual([
      '.env.example',
      '.gitignore',
      'src/app.ts',
      'untracked-notes.md',
    ]);
    expect(initialCheckpoint!.gitContext?.branch).toBe('main');
  });

  it('isolates state between separate workspaces', async () => {
    const workspaceA = path.join(tempRoot, 'ws-a');
    const workspaceB = path.join(tempRoot, 'ws-b');
    await writeFileRel(workspaceA, 'a.ts', 'export const a = 1;\n');
    await writeFileRel(workspaceB, 'b.ts', 'export const b = 2;\n');

    const engine = new RewindEngine({ storageRoot });
    const initA = await engine.initializeWorkspace(workspaceA);
    const initB = await engine.initializeWorkspace(workspaceB);

    expect(initA.workspace.id).not.toBe(initB.workspace.id);
    expect(initA.workspace.storagePath).not.toBe(initB.workspace.storagePath);

    await engine.createCheckpoint(workspaceA, { label: 'A-2' });

    const listA = await engine.listCheckpoints(workspaceA);
    const listB = await engine.listCheckpoints(workspaceB);
    expect(listA).toHaveLength(2);
    expect(listB).toHaveLength(1);
    expect(listB[0]!.label).toBe('Initial workspace checkpoint');
  });

  it('persists workspace initialization and checkpoints across engine restarts', async () => {
    await writeFileRel(workspaceDir, 'main.ts', 'const v = 1;\n');

    const engine1 = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine1.initializeWorkspace(workspaceDir);
    await engine1.createCheckpoint(workspaceDir, { label: 'Second checkpoint' });

    // Simulate restart with a brand new RewindEngine instance
    const engine2 = new RewindEngine({ storageRoot });
    expect(await engine2.isInitialized(workspaceDir)).toBe(true);

    const checkpoints = await engine2.listCheckpoints(workspaceDir);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]!.label).toBe('Second checkpoint');
    expect(checkpoints[1]!.id).toBe(initialCheckpoint!.id);
  });

  it('never silently reports complete when a symlink escapes the workspace', async () => {
    const outsideFile = path.join(tempRoot, 'outside-secret.txt');
    await fs.writeFile(outsideFile, 'outside data', 'utf8');
    await writeFileRel(workspaceDir, 'safe.txt', 'safe\n');

    const linkPath = path.join(workspaceDir, 'escape-link.txt');
    let symlinkCreated = true;
    try {
      await fs.symlink(outsideFile, linkPath);
    } catch {
      // On Windows without Developer Mode / admin, symlinks may require elevated privileges.
      symlinkCreated = false;
    }

    if (!symlinkCreated) {
      return;
    }

    const engine = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    expect(initialCheckpoint!.status).toBe('partial');
    expect(initialCheckpoint!.summary.skippedCount).toBe(1);
    expect(initialCheckpoint!.resources[0]!.skippedFiles[0]).toMatchObject({
      relativePath: 'escape-link.txt',
      reason: 'symlink-escape',
    });
  });

  it('handles concurrent checkpoint creation without losing metadata or duplicating sequences', async () => {
    await writeFileRel(workspaceDir, 'app.ts', 'export const v = 1;\n');
    const engine1 = new RewindEngine({ storageRoot });
    const engine2 = new RewindEngine({ storageRoot });

    await engine1.initializeWorkspace(workspaceDir);

    const concurrentCalls = Array.from({ length: 8 }, (_, idx) => {
      const eng = idx % 2 === 0 ? engine1 : engine2;
      return eng.createCheckpoint(workspaceDir, {
        label: `Concurrent-${idx + 1}`,
        trigger: idx % 2 === 0 ? 'manual' : 'agent',
      });
    });

    const created = await Promise.all(concurrentCalls);
    const ids = new Set(created.map((c) => c.id));
    const sequences = new Set(created.map((c) => c.sequence));
    expect(ids.size).toBe(8);
    expect(sequences.size).toBe(8);

    const all = await engine1.listCheckpoints(workspaceDir);
    expect(all).toHaveLength(9); // 1 initial + 8 concurrent
  });

  it('rebuilds index safely if index.json is missing or corrupted', async () => {
    await writeFileRel(workspaceDir, 'app.ts', 'export const v = 1;\n');
    const engine = new RewindEngine({ storageRoot });
    const { workspace } = await engine.initializeWorkspace(workspaceDir);
    await engine.createCheckpoint(workspaceDir, { label: 'Second' });

    // Simulate interrupted/corrupted index.json write
    await fs.writeFile(path.join(workspace.storagePath, 'index.json'), '{corrupt json', 'utf8');

    const freshEngine = new RewindEngine({ storageRoot });
    const recovered = await freshEngine.listCheckpoints(workspaceDir);
    expect(recovered).toHaveLength(2);
    expect(recovered[0]!.label).toBe('Second');
  });

  it('enforces workspace authorization and rejects invalid or unknown workspace IDs', async () => {
    await writeFileRel(workspaceDir, 'app.ts', 'export const v = 1;\n');
    const engine = new RewindEngine({ storageRoot });
    const { workspace } = await engine.initializeWorkspace(workspaceDir);

    const authorized = await engine.getAuthorizedWorkspaceById(workspace.id);
    expect(authorized.id).toBe(workspace.id);

    await expect(
      engine.getAuthorizedWorkspaceById('../escape-0123456789abcdef'),
    ).rejects.toThrow(/Invalid workspace ID/);

    await expect(
      engine.getAuthorizedWorkspaceById('unknown-ws-0123456789abcdef'),
    ).rejects.toThrow(/Unauthorized or uninitialized/);

    await expect(
      engine.getCheckpointById(workspace.id, '../../etc/passwd'),
    ).rejects.toThrow(/Invalid checkpoint ID/);
  });
});
