import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  isPathInsideRoot,
  validateRelativeRestorePath,
  ExclusionMatcher,
  type AdapterContext,
  type DatabaseSnapshotMetadata,
  type DatabaseTableInfo,
  type RegisteredResourceConfig,
  type ResourceAdapter,
  type ResourceRestoreOutcome,
  type ResourceRestorePreview,
  type ResourceSnapshot,
  type ResourceValidationResult,
  type Workspace,
} from '@rewind/core';
import type { ContentAddressedStore } from '@rewind/storage';

const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

interface SqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => {
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>;
      get(...params: unknown[]): Record<string, unknown> | undefined;
    };
    close(): void;
  };
  backup(sourceDb: unknown, destinationPath: string): Promise<number>;
}

async function loadNodeSqlite(): Promise<SqliteModule> {
  try {
    return (await import('node:sqlite')) as unknown as SqliteModule;
  } catch {
    try {
      const base =
        typeof __filename === 'string' && __filename.length > 0 ? __filename : import.meta.url;
      const req = createRequire(base);
      return req('node:sqlite') as SqliteModule;
    } catch (error) {
      throw new Error(
        `node:sqlite is unavailable in this Node.js runtime (${process.version}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function assertSafeWorkspaceDatabasePath(
  workspaceRoot: string,
  relativePath: string,
): Promise<{ canonicalRoot: string; normalizedRel: string; fullPath: string }> {
  const canonicalRoot = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
  const matcher = await ExclusionMatcher.fromWorkspaceRoot(canonicalRoot);
  const normalizedRel = validateRelativeRestorePath(relativePath, matcher);
  const fullPath = path.resolve(canonicalRoot, ...normalizedRel.split('/'));

  if (!isPathInsideRoot(canonicalRoot, fullPath)) {
    throw new Error(`Database path resolves outside workspace: ${relativePath}`);
  }

  const segments = normalizedRel.split('/');
  let current = canonicalRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    const lstat = await fs.lstat(current).catch(() => null);
    if (!lstat) break;
    if (lstat.isSymbolicLink()) {
      const real = await fs.realpath(current).catch(() => null);
      if (!real || !isPathInsideRoot(canonicalRoot, real)) {
        throw new Error(`Unsafe symlink or junction in database path: ${relativePath}`);
      }
    }
  }

  return { canonicalRoot, normalizedRel, fullPath };
}

async function hasSqliteMagicHeader(filePath: string): Promise<boolean> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_MAGIC_HEADER);
  } finally {
    await handle.close();
  }
}

export function getSqliteSidecarExclusionPatterns(relativeDbPaths: string[]): string[] {
  const patterns: string[] = [];
  for (const relPath of relativeDbPaths) {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) continue;
    patterns.push(`/${normalized}`);
    for (const suffix of SIDECAR_SUFFIXES) {
      patterns.push(`/${normalized}${suffix}`);
    }
  }
  return patterns;
}

export class SqliteAdapter implements ResourceAdapter {
  public readonly id = 'sqlite';
  public readonly resourceType = 'sqlite';
  public readonly displayName = 'SQLite Database';
  public readonly restoreCapable = true;

  public async validate(
    workspace: Workspace,
    config: RegisteredResourceConfig,
  ): Promise<ResourceValidationResult> {
    try {
      const { fullPath } = await assertSafeWorkspaceDatabasePath(
        workspace.rootPath,
        config.relativePath,
      );
      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat?.isFile()) {
        return { valid: false, reason: `SQLite file not found: ${config.relativePath}` };
      }
      if (!(await hasSqliteMagicHeader(fullPath))) {
        return {
          valid: false,
          reason: `File is not a valid SQLite 3 database: ${config.relativePath}`,
        };
      }

      const { DatabaseSync } = await loadNodeSqlite();
      const db = new DatabaseSync(fullPath, { readOnly: true, timeout: 1000 });
      try {
        const row = db.prepare('PRAGMA quick_check').get();
        const checkVal = row ? Object.values(row)[0] : undefined;
        if (checkVal !== 'ok') {
          return {
            valid: false,
            reason: `SQLite quick_check failed: ${String(checkVal)}`,
          };
        }
      } finally {
        db.close();
      }
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async capture(context: AdapterContext): Promise<ResourceSnapshot> {
    const config = context.resourceConfig;
    if (!config) {
      throw new Error('SqliteAdapter requires a RegisteredResourceConfig.');
    }

    const capturedAt = new Date().toISOString();
    const tempBackupPath = path.join(
      context.workspace.storagePath,
      `sqlite-backup-${randomUUID().slice(0, 8)}.db`,
    );

    try {
      const validation = await this.validate(context.workspace, config);
      if (!validation.valid) {
        return {
          adapterId: this.id,
          resourceId: config.id,
          resourceType: this.resourceType,
          label: config.displayName,
          capturedAt,
          status: 'failed',
          restoreCapable: true,
          error: validation.reason,
          skippedFiles: [],
          excludedCount: 0,
          deduplicatedCount: 0,
        };
      }

      const { fullPath, normalizedRel } = await assertSafeWorkspaceDatabasePath(
        context.workspace.rootPath,
        config.relativePath,
      );
      const { DatabaseSync, backup } = await loadNodeSqlite();

      // Use SQLite's online backup API to capture committed state including WAL frames.
      const sourceDb = new DatabaseSync(fullPath, { readOnly: true, timeout: 5000 });
      try {
        await backup(sourceDb, tempBackupPath);
      } finally {
        sourceDb.close();
      }

      let journalMode = 'delete';
      const tables: DatabaseTableInfo[] = [];
      let integrityCheck: 'ok' | 'failed' = 'failed';

      const backupDb = new DatabaseSync(tempBackupPath, { readOnly: true });
      try {
        const icRow = backupDb.prepare('PRAGMA integrity_check').get();
        integrityCheck = icRow && Object.values(icRow)[0] === 'ok' ? 'ok' : 'failed';

        const jmRow = backupDb.prepare('PRAGMA journal_mode').get();
        if (jmRow) {
          journalMode = String(Object.values(jmRow)[0] ?? 'delete');
        }

        const tableRows = backupDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all();

        for (const t of tableRows) {
          const tableName = String(t.name);
          const escaped = tableName.replace(/"/g, '""');
          const colRows = backupDb.prepare(`PRAGMA table_info("${escaped}")`).all();
          tables.push({
            name: tableName,
            columns: colRows.map((c) => String(c.name)),
          });
        }
      } finally {
        backupDb.close();
      }

      if (integrityCheck !== 'ok') {
        throw new Error(`Captured SQLite backup failed integrity_check for ${normalizedRel}`);
      }

      const putRes = await context.blobStore.putFile(tempBackupPath);
      const dbMeta: DatabaseSnapshotMetadata = {
        resourceId: config.id,
        databaseName: path.posix.basename(normalizedRel),
        relativePath: normalizedRel,
        sha256: putRes.sha256,
        size: putRes.size,
        capturedAt,
        journalMode,
        tableCount: tables.length,
        tables,
        integrityCheck,
      };

      return {
        adapterId: this.id,
        resourceId: config.id,
        resourceType: this.resourceType,
        label: config.displayName,
        capturedAt,
        status: 'complete',
        restoreCapable: true,
        databaseSnapshot: dbMeta,
        skippedFiles: [],
        excludedCount: 0,
        deduplicatedCount: putRes.deduplicated ? 1 : 0,
      };
    } catch (error) {
      return {
        adapterId: this.id,
        resourceId: config.id,
        resourceType: this.resourceType,
        label: config.displayName,
        capturedAt,
        status: 'failed',
        restoreCapable: true,
        error: error instanceof Error ? error.message : String(error),
        skippedFiles: [],
        excludedCount: 0,
        deduplicatedCount: 0,
      };
    } finally {
      await fs.rm(tempBackupPath, { force: true }).catch(() => undefined);
    }
  }

  public describe(snapshot: ResourceSnapshot): string {
    const db = snapshot.databaseSnapshot;
    if (!db) {
      return `${snapshot.label}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`;
    }
    return `${db.databaseName} (${db.tableCount} tables, ${db.size} bytes, integrity=${db.integrityCheck})`;
  }

  public async previewRestore(
    workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<ResourceRestorePreview> {
    const dbMeta = snapshot.databaseSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'sqlite';
    const warnings: string[] = [
      'Stop any application or process actively writing to this SQLite database before restoring.',
    ];

    if (!dbMeta || snapshot.status !== 'complete') {
      return {
        resourceId,
        resourceType: this.resourceType,
        label: snapshot.label,
        action: 'skip',
        reason: snapshot.error ?? 'No valid SQLite snapshot available',
        warnings,
      };
    }

    const relPath = config?.relativePath ?? dbMeta.relativePath;
    const { fullPath } = await assertSafeWorkspaceDatabasePath(workspace.rootPath, relPath);
    const exists = await fs
      .stat(fullPath)
      .then((s) => s.isFile())
      .catch(() => false);

    let currentSha256: string | undefined;
    if (exists) {
      const data = await fs.readFile(fullPath);
      currentSha256 = createHash('sha256').update(data).digest('hex');
    }

    return {
      resourceId,
      resourceType: this.resourceType,
      label: snapshot.label,
      action: 'restore',
      targetSha256: dbMeta.sha256,
      currentSha256,
      warnings,
    };
  }

  public async restore(
    workspace: Workspace,
    blobStore: ContentAddressedStore,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<ResourceRestoreOutcome> {
    const dbMeta = snapshot.databaseSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'sqlite';
    if (!dbMeta || snapshot.status !== 'complete') {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        error: snapshot.error ?? 'Snapshot does not contain a valid SQLite backup.',
      };
    }

    const stagingPath = path.join(
      workspace.storagePath,
      `sqlite-restore-${randomUUID().slice(0, 8)}.db`,
    );

    try {
      // 1. Verify snapshot blob integrity before touching target database
      if (!(await blobStore.hasBlob(dbMeta.sha256))) {
        throw new Error(`Missing SQLite snapshot blob: ${dbMeta.sha256}`);
      }
      const blob = await blobStore.getBlob(dbMeta.sha256);
      const actualHash = createHash('sha256').update(blob).digest('hex');
      if (actualHash !== dbMeta.sha256) {
        throw new Error(
          `Corrupted SQLite snapshot blob: expected ${dbMeta.sha256}, got ${actualHash}`,
        );
      }

      await fs.writeFile(stagingPath, blob);
      const { DatabaseSync, backup } = await loadNodeSqlite();

      // Verify staging DB integrity
      const stagingCheckDb = new DatabaseSync(stagingPath, { readOnly: true });
      try {
        const ic = stagingCheckDb.prepare('PRAGMA integrity_check').get();
        if (!ic || Object.values(ic)[0] !== 'ok') {
          throw new Error('Staged SQLite snapshot failed integrity_check.');
        }
      } finally {
        stagingCheckDb.close();
      }

      // 2. Validate target path and check for active writers
      const relPath = config?.relativePath ?? dbMeta.relativePath;
      const { fullPath } = await assertSafeWorkspaceDatabasePath(workspace.rootPath, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });

      const targetExists = await fs
        .stat(fullPath)
        .then((s) => s.isFile())
        .catch(() => false);

      if (targetExists) {
        const probeDb = new DatabaseSync(fullPath, { timeout: 200 });
        try {
          // Acquire EXCLUSIVE lock to ensure no active readers or writers hold the DB.
          probeDb.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK;');
        } catch (err) {
          throw new Error(
            `Database "${relPath}" has active connections or is locked by another process. Stop all writers/readers and retry. (${err instanceof Error ? err.message : String(err)})`,
          );
        } finally {
          probeDb.close();
        }
      }

      // Check that sidecar files are not held open by another process before cleanup.
      for (const suffix of SIDECAR_SUFFIXES) {
        const sidecarPath = `${fullPath}${suffix}`;
        const sidecarExists = await fs
          .stat(sidecarPath)
          .then((s) => s.isFile())
          .catch(() => false);
        if (sidecarExists) {
          try {
            const handle = await fs.open(sidecarPath, 'r+');
            await handle.close();
          } catch (err) {
            throw new Error(
              `Database sidecar "${path.basename(sidecarPath)}" is in active use. Stop the application before restoring. (${err instanceof Error ? err.message : String(err)})`,
            );
          }
          await fs.rm(sidecarPath, { force: true });
        }
      }

      const stagingDb = new DatabaseSync(stagingPath, { readOnly: true });
      try {
        await backup(stagingDb, fullPath);
      } finally {
        stagingDb.close();
      }

      // 4. Post-restore integrity verification on disk
      const verifyDb = new DatabaseSync(fullPath, { readOnly: true });
      let integrityCheck: 'ok' | 'failed' = 'failed';
      try {
        const ic = verifyDb.prepare('PRAGMA integrity_check').get();
        integrityCheck = ic && Object.values(ic)[0] === 'ok' ? 'ok' : 'failed';
      } finally {
        verifyDb.close();
      }

      if (integrityCheck !== 'ok') {
        return {
          resourceId,
          resourceType: this.resourceType,
          status: 'failed',
          integrityCheck: 'failed',
          error: 'Restored SQLite database failed post-restore integrity_check.',
        };
      }

      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'verified',
        integrityCheck: 'ok',
      };
    } catch (error) {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        integrityCheck: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      await fs.rm(stagingPath, { force: true }).catch(() => undefined);
    }
  }

  public async verifyRestore(
    workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<{ verified: boolean; detail?: string }> {
    const dbMeta = snapshot.databaseSnapshot;
    if (!dbMeta) {
      return { verified: false, detail: 'No database metadata in snapshot' };
    }
    try {
      const relPath = config?.relativePath ?? dbMeta.relativePath;
      const { fullPath } = await assertSafeWorkspaceDatabasePath(workspace.rootPath, relPath);
      const { DatabaseSync } = await loadNodeSqlite();
      const db = new DatabaseSync(fullPath, { readOnly: true });
      try {
        const ic = db.prepare('PRAGMA integrity_check').get();
        const ok = ic && Object.values(ic)[0] === 'ok';
        return {
          verified: Boolean(ok),
          detail: ok ? 'PRAGMA integrity_check = ok' : 'PRAGMA integrity_check failed',
        };
      } finally {
        db.close();
      }
    } catch (error) {
      return {
        verified: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
