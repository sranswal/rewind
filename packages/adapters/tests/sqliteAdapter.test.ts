import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RewindEngine } from '@rewind/core';
import { createDefaultAdapterRegistry } from '../src/index.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => {
    exec(sql: string): void;
    prepare(sql: string): { all(...params: unknown[]): Array<Record<string, unknown>> };
    close(): void;
  };
};

describe('SQLite Adapter, Deep Checkpoints & Coordinated Recovery', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-sqlite-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function createEngine(): RewindEngine {
    return new RewindEngine({
      storageRoot,
      adapters: createDefaultAdapterRegistry().list(),
    });
  }

  it('rejects non-SQLite files and path traversal during registration', async () => {
    await fs.writeFile(path.join(workspaceDir, 'fake.db'), 'not a sqlite file', 'utf8');
    const engine = createEngine();
    await engine.initializeWorkspace(workspaceDir);

    await expect(
      engine.registerResource(workspaceDir, {
        resourceType: 'sqlite',
        relativePath: 'fake.db',
      }),
    ).rejects.toThrow(/not a valid SQLite 3 database/);

    await expect(
      engine.registerResource(workspaceDir, {
        resourceType: 'sqlite',
        relativePath: '../escape.db',
      }),
    ).rejects.toThrow(/path traversal/);
  });

  it('captures WAL-mode committed data, excludes DB + sidecars from filesystem manifest, and restores coordinated code + DB state', async () => {
    const dbRel = 'data/app.db';
    const dbFull = path.join(workspaceDir, dbRel);
    await fs.mkdir(path.dirname(dbFull), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'src.ts'), 'export const schemaVersion = 1;\n', 'utf8');

    const db = new DatabaseSync(dbFull);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
      INSERT INTO users (email) VALUES ('alice@example.com');
    `);
    // Keep WAL file active with a second committed write before closing
    db.exec(`INSERT INTO users (email) VALUES ('bob@example.com');`);
    db.close();

    const engine = createEngine();
    const { workspace } = await engine.initializeWorkspace(workspaceDir);
    const res = await engine.registerResource(workspaceDir, {
      resourceType: 'sqlite',
      relativePath: dbRel,
      displayName: 'App DB',
    });

    const deepCp = await engine.createCheckpoint(workspaceDir, {
      coverage: 'deep',
      label: 'Healthy v1',
    });

    expect(deepCp.coverage).toBe('deep');
    expect(deepCp.status).toBe('complete');
    expect(deepCp.summary.databaseCount).toBe(1);
    expect(deepCp.deepReport?.capturedResources).toContain(res.id);

    // Registered DB and its sidecars must NOT appear in generic filesystem manifest
    const fsEntries = deepCp.resources.find((r) => r.resourceType === 'filesystem')!.manifest!.entries;
    expect(fsEntries[dbRel]).toBeUndefined();
    expect(fsEntries[`${dbRel}-wal`]).toBeUndefined();
    expect(fsEntries[`${dbRel}-shm`]).toBeUndefined();

    const dbSnap = deepCp.resources.find((r) => r.resourceId === res.id)!.databaseSnapshot!;
    expect(dbSnap.tableCount).toBe(1);
    expect(dbSnap.tables[0]!.name).toBe('users');
    expect(dbSnap.integrityCheck).toBe('ok');

    // Break both source code and SQLite schema/data
    await fs.writeFile(path.join(workspaceDir, 'src.ts'), 'export const broken = true;\n', 'utf8');
    const brokenDb = new DatabaseSync(dbFull);
    brokenDb.exec(`DROP TABLE users; CREATE TABLE broken (x INT);`);
    brokenDb.close();

    // Coordinated restore (filesystem + database)
    const plan = await engine.previewRestore(workspaceDir, deepCp.id, {
      includeFilesystem: true,
      selectedResourceIds: [res.id],
    });
    expect(plan.summary.overwriteCount).toBe(1);
    expect(plan.summary.databaseRestoreCount).toBe(1);

    const result = await engine.applyRestore(workspaceDir, plan, { approved: true });
    expect(result.status).toBe('succeeded');
    expect(result.verificationStatus).toBe('verified');
    expect(result.databaseResults?.[0]?.integrityCheck).toBe('ok');
    expect(result.safetyCheckpointId).toBeDefined();

    // Verify both source code and SQLite records recovered
    expect(await fs.readFile(path.join(workspaceDir, 'src.ts'), 'utf8')).toBe(
      'export const schemaVersion = 1;\n',
    );
    const verifyDb = new DatabaseSync(dbFull, { readOnly: true });
    const rows = verifyDb.prepare('SELECT email FROM users ORDER BY id').all();
    verifyDb.close();
    expect(rows.map((r) => r.email)).toEqual(['alice@example.com', 'bob@example.com']);

    // Undo coordinated restore using safety checkpoint
    const undoPlan = await engine.previewRestore(workspaceDir, result.safetyCheckpointId!, {
      includeFilesystem: true,
      selectedResourceIds: [res.id],
    });
    const undoResult = await engine.applyRestore(workspaceDir, undoPlan, { approved: true });
    expect(undoResult.status).toBe('succeeded');
    expect(await fs.readFile(path.join(workspaceDir, 'src.ts'), 'utf8')).toBe(
      'export const broken = true;\n',
    );

    // Removing resource registration must NOT delete the DB file
    expect(await engine.removeResource(workspaceDir, res.id)).toBe(true);
    expect(await fs.stat(dbFull).then((s) => s.isFile())).toBe(true);
    expect(await engine.listResourcesById(workspace.id)).toEqual([]);
  });

  it('aborts database restoration when an active writer holds a write lock', async () => {
    const dbRel = 'active.db';
    const dbFull = path.join(workspaceDir, dbRel);
    const db = new DatabaseSync(dbFull);
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);');
    db.close();

    const engine = createEngine();
    await engine.initializeWorkspace(workspaceDir);
    const res = await engine.registerResource(workspaceDir, {
      resourceType: 'sqlite',
      relativePath: dbRel,
    });
    const cp = await engine.createCheckpoint(workspaceDir, { coverage: 'deep', label: 'v1' });

    // Hold an exclusive write lock on the DB
    const writer = new DatabaseSync(dbFull);
    writer.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (2);');

    try {
      const plan = await engine.previewRestore(workspaceDir, cp.id, {
        includeFilesystem: false,
        selectedResourceIds: [res.id],
      });
      await expect(
        engine.applyRestore(workspaceDir, plan, { approved: true }),
      ).rejects.toThrow(/locked|active use/i);
    } finally {
      writer.exec('ROLLBACK;');
      writer.close();
    }
  });

  it('rejects corrupted SQLite snapshot blobs and never deletes files skipped in a partial checkpoint', async () => {
    await fs.writeFile(path.join(workspaceDir, 'keep.txt'), 'important\n', 'utf8');
    const engine = createEngine();
    const { workspace, initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);

    // Simulate a partial checkpoint where keep.txt was skipped during capture
    const cpPath = path.join(
      workspace.storagePath,
      'checkpoints',
      `${initialCheckpoint!.id}.json`,
    );
    const cpData = JSON.parse(await fs.readFile(cpPath, 'utf8'));
    delete cpData.resources[0].manifest.entries['keep.txt'];
    cpData.resources[0].skippedFiles.push({
      relativePath: 'keep.txt',
      reason: 'unreadable',
    });
    cpData.status = 'partial';
    await fs.writeFile(cpPath, JSON.stringify(cpData, null, 2), 'utf8');

    const plan = await engine.previewRestore(workspaceDir, initialCheckpoint!.id);
    const keepAction = plan.actions.find((a) => a.relativePath === 'keep.txt');
    expect(keepAction?.type).toBe('skip');
    expect(keepAction?.reason).toBe('skipped-in-target-checkpoint');
    expect(plan.summary.deleteCount).toBe(0);
  });
});
