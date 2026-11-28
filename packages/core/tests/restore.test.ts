import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RewindEngine } from '../src/engine.js';
import { StaleRestorePlanError, UnsafeRestorePathError } from '../src/restore.js';

async function writeFileRel(root: string, relPath: string, content: string | Buffer): Promise<void> {
  const fullPath = path.join(root, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content);
}

describe('Restore Engine & Restore Requests', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-restore-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('restores modified, deleted, added, and binary files, creates safety backup, and supports undo', async () => {
    const binaryOriginal = Buffer.from([0x00, 0xff, 0x10, 0x20, 0x89, 0x50, 0x4e, 0x47]);
    await writeFileRel(workspaceDir, 'src/app.ts', 'export const v = 1;\n');
    await writeFileRel(workspaceDir, 'keep.txt', 'unchanged\n');
    await writeFileRel(workspaceDir, 'assets/logo.bin', binaryOriginal);
    await writeFileRel(workspaceDir, '.env', 'SECRET=keep-me-untouched\n');

    const engine = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);
    const cp1 = initialCheckpoint!;

    // Mutate workspace: modify, delete, add, and corrupt binary
    await writeFileRel(workspaceDir, 'src/app.ts', 'export const v = 999;\n');
    await fs.rm(path.join(workspaceDir, 'keep.txt'));
    await writeFileRel(workspaceDir, 'extra.txt', 'should be removed\n');
    await writeFileRel(workspaceDir, 'assets/logo.bin', Buffer.from([0x01, 0x02]));

    const plan = await engine.previewRestore(workspaceDir, cp1.id);
    expect(plan.summary.overwriteCount).toBe(2); // src/app.ts, assets/logo.bin
    expect(plan.summary.createCount).toBe(1); // keep.txt
    expect(plan.summary.deleteCount).toBe(1); // extra.txt

    const result = await engine.applyRestore(workspaceDir, plan, { approved: true });
    expect(result.status).toBe('succeeded');
    expect(result.verificationStatus).toBe('verified');
    expect(result.safetyCheckpointId).toBeDefined();
    expect(result.postRestoreCheckpointId).toBeDefined();

    expect(await fs.readFile(path.join(workspaceDir, 'src/app.ts'), 'utf8')).toBe(
      'export const v = 1;\n',
    );
    expect(await fs.readFile(path.join(workspaceDir, 'keep.txt'), 'utf8')).toBe('unchanged\n');
    expect(await fs.readFile(path.join(workspaceDir, 'assets/logo.bin'))).toEqual(binaryOriginal);
    await expect(fs.stat(path.join(workspaceDir, 'extra.txt'))).rejects.toThrow();
    // Excluded secret file must remain untouched
    expect(await fs.readFile(path.join(workspaceDir, '.env'), 'utf8')).toBe(
      'SECRET=keep-me-untouched\n',
    );

    // Undo restoration by restoring the pre-restore safety checkpoint
    const undoPlan = await engine.previewRestore(workspaceDir, result.safetyCheckpointId!);
    const undoResult = await engine.applyRestore(workspaceDir, undoPlan, { approved: true });
    expect(undoResult.status).toBe('succeeded');
    expect(await fs.readFile(path.join(workspaceDir, 'src/app.ts'), 'utf8')).toBe(
      'export const v = 999;\n',
    );
    expect(await fs.readFile(path.join(workspaceDir, 'extra.txt'), 'utf8')).toBe(
      'should be removed\n',
    );
  });

  it('supports selective restoration of individual files', async () => {
    await writeFileRel(workspaceDir, 'a.txt', 'a1\n');
    await writeFileRel(workspaceDir, 'b.txt', 'b1\n');

    const engine = new RewindEngine({ storageRoot });
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    await writeFileRel(workspaceDir, 'a.txt', 'a2\n');
    await writeFileRel(workspaceDir, 'b.txt', 'b2\n');

    const plan = await engine.previewRestore(workspaceDir, initialCheckpoint!.id, ['a.txt']);
    expect(plan.summary.overwriteCount).toBe(1);
    const result = await engine.applyRestore(workspaceDir, plan, { approved: true });
    expect(result.status).toBe('succeeded');

    expect(await fs.readFile(path.join(workspaceDir, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(await fs.readFile(path.join(workspaceDir, 'b.txt'), 'utf8')).toBe('b2\n');
  });

  it('rejects stale restore plans, corrupted blobs, and unsafe paths', async () => {
    await writeFileRel(workspaceDir, 'a.txt', 'v1\n');
    const engine = new RewindEngine({ storageRoot });
    const { workspace, initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    await writeFileRel(workspaceDir, 'a.txt', 'v2\n');
    const plan = await engine.previewRestore(workspaceDir, initialCheckpoint!.id);

    // Modify file after preview -> stale plan rejected
    await writeFileRel(workspaceDir, 'a.txt', 'v3\n');
    await expect(
      engine.applyRestore(workspaceDir, plan, { approved: true }),
    ).rejects.toBeInstanceOf(StaleRestorePlanError);

    // Path traversal / protected path rejected
    await expect(
      engine.previewRestore(workspaceDir, initialCheckpoint!.id, ['../outside.txt']),
    ).rejects.toBeInstanceOf(UnsafeRestorePathError);
    await expect(
      engine.previewRestore(workspaceDir, initialCheckpoint!.id, ['.env']),
    ).rejects.toBeInstanceOf(UnsafeRestorePathError);

    // Corrupted blob rejected
    const entry = initialCheckpoint!.resources[0]!.manifest!.entries['a.txt']!;
    const blobPath = path.join(
      workspace.storagePath,
      'objects',
      entry.sha256.slice(0, 2),
      entry.sha256,
    );
    await fs.writeFile(blobPath, 'corrupted-data', 'utf8');
    await expect(engine.previewRestore(workspaceDir, initialCheckpoint!.id)).rejects.toThrow(
      /Corrupted content blob/,
    );
  });

  it('recovers valid-but-outdated index.json and handles restore requests with expiration and replay protection', async () => {
    await writeFileRel(workspaceDir, 'app.ts', 'v1\n');
    const engine = new RewindEngine({ storageRoot });
    const { workspace, initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    await writeFileRel(workspaceDir, 'app.ts', 'v2\n');
    const cp2 = await engine.createCheckpoint(workspaceDir, { label: 'Second' });

    // Simulate valid-but-outdated index.json (missing cp2)
    const indexPath = path.join(workspace.storagePath, 'index.json');
    await fs.writeFile(
      indexPath,
      JSON.stringify({
        workspaceId: workspace.id,
        checkpointIds: [initialCheckpoint!.id],
        lastSequence: 1,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const recovered = await engine.listCheckpoints(workspaceDir);
    expect(recovered.map((c) => c.id)).toEqual([cp2.id, initialCheckpoint!.id]);

    // Restore request lifecycle: create -> approve -> replay rejected
    const req = await engine.createRestoreRequestById(
      workspace.id,
      initialCheckpoint!.id,
      'Rollback test',
    );
    expect(req.status).toBe('pending');

    const approved = await engine.approveRestoreRequest(workspaceDir, req.requestId);
    expect(approved.request.status).toBe('completed');
    expect(approved.result.status).toBe('succeeded');

    // Replay must fail
    await expect(engine.approveRestoreRequest(workspaceDir, req.requestId)).rejects.toThrow(
      /no longer pending/,
    );

    // Expired request must fail
    const expiredReq = await engine.createRestoreRequestById(
      workspace.id,
      cp2.id,
      'Short TTL',
      undefined,
      1,
    );
    await new Promise((r) => setTimeout(r, 1100));
    const loadedExpired = await engine.getRestoreRequestById(workspace.id, expiredReq.requestId);
    expect(loadedExpired?.status).toBe('expired');
    await expect(engine.approveRestoreRequest(workspaceDir, expiredReq.requestId)).rejects.toThrow(
      /no longer pending/,
    );
  });
});
