import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryCredentialProvider,
  redactSecrets,
  RewindEngine,
  UnsafeRestorePathError,
} from '@rewind/core';
import {
  buildPgDumpArgs,
  buildPgEnv,
  buildPgRestoreArgs,
  FilesystemAdapter,
  NeonAdapter,
  parsePostgresConnectionString,
  PostgresAdapter,
  SqliteAdapter,
} from '../src/index.js';

describe('Cloud Adapters, Credential Security & Historical DB Safety', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-cloud-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'app.ts'), 'export const ok = true;\n', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('redacts PostgreSQL URIs and Bearer tokens from error messages', () => {
    const raw =
      'Failed connecting to postgresql://devuser:superSecret99@ep-cool.neon.tech/neondb with Bearer napi_secret_token_123';
    const scrubbed = redactSecrets(raw, ['superSecret99', 'napi_secret_token_123']);
    expect(scrubbed).not.toContain('superSecret99');
    expect(scrubbed).not.toContain('napi_secret_token_123');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('parses PostgreSQL connection strings and builds password-free pg_dump/pg_restore args', () => {
    const parsed = parsePostgresConnectionString(
      'postgresql://admin:pass123@ep-test-pooler.us-east-2.aws.neon.tech:5432/appdb?sslmode=require',
    );
    expect(parsed.host).toBe('ep-test-pooler.us-east-2.aws.neon.tech');
    expect(parsed.database).toBe('appdb');
    expect(parsed.sslMode).toBe('require');
    expect(parsed.isPooledLikely).toBe(true);

    const env = buildPgEnv(parsed, {});
    expect(env.PGPASSWORD).toBe('pass123');
    expect(env.PGSSLMODE).toBe('require');

    const dumpArgs = buildPgDumpArgs('/tmp/out.dump', ['public', 'app']);
    expect(dumpArgs).toContain('--format=custom');
    expect(dumpArgs).toContain('--no-password');
    expect(dumpArgs.join(' ')).not.toContain('pass123');

    const restoreArgs = buildPgRestoreArgs('/tmp/out.dump', 'target_db', ['public']);
    expect(restoreArgs).toContain('--exit-on-error');
    expect(restoreArgs).toContain('--dbname');
    expect(restoreArgs.join(' ')).not.toContain('pass123');

    expect(() => parsePostgresConnectionString('mysql://localhost/db')).toThrow(
      /Unsupported protocol/,
    );
  });

  it('prevents historical filesystem checkpoints from overwriting a registered SQLite DB', async () => {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const { DatabaseSync: NodeDb } = req('node:sqlite') as { DatabaseSync: typeof DatabaseSync };

    const dbRel = 'data/app.db';
    const dbFull = path.join(workspaceDir, dbRel);
    await fs.mkdir(path.dirname(dbFull), { recursive: true });
    const db = new NodeDb(dbFull);
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);');
    db.close();

    const engine = new RewindEngine({
      storageRoot,
      adapters: [new FilesystemAdapter(), new SqliteAdapter()],
    });

    // Historical Light checkpoint created BEFORE DB was registered (contains data/app.db in FS manifest)
    const { initialCheckpoint } = await engine.initializeWorkspace(workspaceDir);
    expect(
      initialCheckpoint!.resources[0]!.manifest!.entries[dbRel],
    ).toBeDefined();

    // Now register data/app.db as a protected SQLite resource
    await engine.registerResource(workspaceDir, {
      resourceType: 'sqlite',
      relativePath: dbRel,
    });

    // Generic selective filesystem restore of data/app.db must be rejected
    await expect(
      engine.previewRestore(workspaceDir, initialCheckpoint!.id, [dbRel]),
    ).rejects.toBeInstanceOf(UnsafeRestorePathError);

    // Full preview must skip data/app.db rather than overwriting it
    const fullPlan = await engine.previewRestore(workspaceDir, initialCheckpoint!.id);
    const dbAction = fullPlan.actions.find((a) => a.relativePath === dbRel);
    expect(dbAction?.type).toBe('skip');
    expect(dbAction?.reason).toBe('excluded-or-registered-resource');
  });

  it('captures Neon PITR reference, detects expiration, and restores into an isolated branch without mutating source', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.endsWith('/projects/proj-123') && method === 'GET') {
        return new Response(
          JSON.stringify({
            project: { id: 'proj-123', name: 'rewind-dev', history_retention_seconds: 21600 },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/projects/proj-123/branches/br-main') && method === 'GET') {
        return new Response(
          JSON.stringify({
            branch: { id: 'br-main', project_id: 'proj-123', name: 'main', primary: true },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/projects/proj-123/branches') && method === 'POST') {
        return new Response(
          JSON.stringify({
            branch: { id: 'br-recovery-1', project_id: 'proj-123', name: 'rewind-restore-test' },
            endpoints: [{ id: 'ep-1', host: 'ep-recovery.neon.tech' }],
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/projects/proj-123/branches/br-recovery-1/databases') && method === 'GET') {
        return new Response(
          JSON.stringify({
            databases: [{ id: 1, branch_id: 'br-recovery-1', name: 'neondb', owner_name: 'neondb_owner' }],
          }),
          { status: 200 },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const creds = new InMemoryCredentialProvider();
    const neonAdapter = new NeonAdapter(mockFetch);
    const engine = new RewindEngine({
      storageRoot,
      adapters: [new FilesystemAdapter(), neonAdapter, new PostgresAdapter()],
      credentialProvider: creds,
    });

    const { workspace } = await engine.initializeWorkspace(workspaceDir);
    const res = await engine.registerResource(workspaceDir, {
      resourceType: 'neon',
      provider: 'neon',
      displayName: 'Neon Dev DB',
      databaseName: 'neondb',
      neonProjectId: 'proj-123',
      neonBranchId: 'br-main',
      neonBranchName: 'main',
      isDevelopmentConfirmed: true,
      secretValue: 'napi_super_secret_key',
    });

    // Verify resources.json contains NO plaintext API key
    const resourcesRaw = await fs.readFile(
      path.join(workspace.storagePath, 'resources.json'),
      'utf8',
    );
    expect(resourcesRaw).not.toContain('napi_super_secret_key');
    expect(resourcesRaw).toContain(res.credentialRef!);

    const deepCp = await engine.createCheckpoint(workspaceDir, {
      coverage: 'deep',
      label: 'Neon healthy v1',
    });
    expect(deepCp.status).toBe('complete');
    expect(deepCp.summary.cloudDatabaseCount).toBe(1);

    const neonSnap = deepCp.resources.find((r) => r.resourceId === res.id)!;
    expect(neonSnap.cloudSnapshot?.captureKind).toBe('provider-pitr-reference');
    expect(neonSnap.cloudSnapshot?.recoverable).toBe(true);

    // Preview & restore into isolated branch
    const plan = await engine.previewRestore(workspaceDir, deepCp.id, {
      includeFilesystem: false,
      selectedResourceIds: [res.id],
    });
    expect(plan.databaseActions?.[0]?.isolatedTarget).toBe(true);
    expect(plan.databaseActions?.[0]?.modifiesOriginal).toBe(false);

    const restoreRes = await engine.applyRestore(workspaceDir, plan, {
      approved: true,
      cloudOptions: {
        [res.id]: { targetBranchName: 'rewind-restore-test', isolatedTarget: true },
      },
    });
    expect(restoreRes.status).toBe('succeeded');
    expect(restoreRes.databaseResults?.[0]?.originalUntouched).toBe(true);
    expect(restoreRes.databaseResults?.[0]?.isolatedTargetCreated).toBe(
      'rewind-restore-test (br-recovery-1)',
    );

    const postBranchCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/branches'));
    expect(postBranchCall).toBeDefined();
    expect(JSON.parse(postBranchCall!.body!)).toMatchObject({
      branch: {
        name: 'rewind-restore-test',
        parent_id: 'br-main',
      },
      endpoints: [{ type: 'read_write' }],
    });

    // Simulate expired Neon retention window
    const cpPath = path.join(workspace.storagePath, 'checkpoints', `${deepCp.id}.json`);
    const cpJson = JSON.parse(await fs.readFile(cpPath, 'utf8'));
    cpJson.resources[1].cloudSnapshot.retentionExpiresAt = '2020-01-01T00:00:00.000Z';
    await fs.writeFile(cpPath, JSON.stringify(cpJson, null, 2), 'utf8');

    const expiredPlan = await engine.previewRestore(workspaceDir, deepCp.id, {
      includeFilesystem: false,
      selectedResourceIds: [res.id],
    });
    expect(expiredPlan.databaseActions?.[0]?.type).toBe('skip');
    expect(expiredPlan.databaseActions?.[0]?.expired).toBe(true);
  });

  it('handles Neon API branch-limit errors gracefully without leaking API key', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/projects/proj-123') && method === 'GET') {
        return new Response(
          JSON.stringify({ project: { id: 'proj-123', name: 'dev', history_retention_seconds: 21600 } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/branches/br-main') && method === 'GET') {
        return new Response(
          JSON.stringify({ branch: { id: 'br-main', project_id: 'proj-123', name: 'main' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/branches') && method === 'POST') {
        return new Response(
          JSON.stringify({ message: 'branches limit exceeded for project' }),
          { status: 422 },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const creds = new InMemoryCredentialProvider();
    const engine = new RewindEngine({
      storageRoot,
      adapters: [new FilesystemAdapter(), new NeonAdapter(mockFetch)],
      credentialProvider: creds,
    });
    await engine.initializeWorkspace(workspaceDir);
    const res = await engine.registerResource(workspaceDir, {
      resourceType: 'neon',
      provider: 'neon',
      displayName: 'Neon Limit Test',
      databaseName: 'neondb',
      neonProjectId: 'proj-123',
      neonBranchId: 'br-main',
      isDevelopmentConfirmed: true,
      secretValue: 'napi_secret_should_not_leak',
    });

    const cp = await engine.createCheckpoint(workspaceDir, { coverage: 'deep', label: 'v1' });
    const plan = await engine.previewRestore(workspaceDir, cp.id, {
      includeFilesystem: false,
      selectedResourceIds: [res.id],
    });
    const result = await engine.applyRestore(workspaceDir, plan, { approved: true });
    expect(result.status).toBe('failed');
    expect(result.databaseResults?.[0]?.error).toContain('422');
    expect(result.databaseResults?.[0]?.error).not.toContain('napi_secret_should_not_leak');
  });
});
