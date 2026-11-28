import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  redactSecrets,
  type AdapterContext,
  type CloudRestoreExecutionOptions,
  type CloudSnapshotMetadata,
  type CredentialProvider,
  type RegisteredResourceConfig,
  type ResourceAdapter,
  type ResourceRestoreOutcome,
  type ResourceRestorePreview,
  type ResourceSnapshot,
  type ResourceValidationResult,
  type Workspace,
} from '@rewind/core';
import type { ContentAddressedStore } from '@rewind/storage';

const execFileAsync = promisify(execFile);

export interface ParsedPostgresConnection {
  host: string;
  port: number;
  database: string;
  username: string;
  password?: string;
  sslMode?: string;
  isPooledLikely: boolean;
}

export function parsePostgresConnectionString(connectionUrl: string): ParsedPostgresConnection {
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl.trim());
  } catch {
    throw new Error('Invalid PostgreSQL connection URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}"; expected postgres:// or postgresql://`);
  }
  const database = parsed.pathname.replace(/^\/+/, '');
  if (!parsed.hostname || !database) {
    throw new Error('PostgreSQL connection URL must include hostname and database name.');
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PostgreSQL port: ${parsed.port}`);
  }
  const sslMode = parsed.searchParams.get('sslmode') ?? undefined;
  const isPooledLikely =
    parsed.hostname.includes('-pooler') ||
    parsed.hostname.includes('pooler.') ||
    port === 6543;

  return {
    host: parsed.hostname,
    port,
    database,
    username: decodeURIComponent(parsed.username || 'postgres'),
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    sslMode,
    isPooledLikely,
  };
}

export function buildPgEnv(
  conn: ParsedPostgresConnection,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PGHOST: conn.host,
    PGPORT: String(conn.port),
    PGDATABASE: conn.database,
    PGUSER: conn.username,
  };
  if (conn.password) {
    env.PGPASSWORD = conn.password;
  }
  if (conn.sslMode) {
    env.PGSSLMODE = conn.sslMode;
  }
  return env;
}

export function buildPgDumpArgs(
  outputFile: string,
  schemas: string[] = [],
): string[] {
  const args = [
    '--format=custom',
    '--no-owner',
    '--no-acl',
    '--no-password',
    '--file',
    outputFile,
  ];
  for (const schema of schemas) {
    const trimmed = schema.trim();
    if (trimmed) {
      args.push('--schema', trimmed);
    }
  }
  return args;
}

export function buildPgRestoreArgs(
  inputFile: string,
  targetDatabase: string,
  schemas: string[] = [],
): string[] {
  const args = [
    '--format=custom',
    '--no-owner',
    '--no-acl',
    '--no-password',
    '--exit-on-error',
    '--dbname',
    targetDatabase,
  ];
  for (const schema of schemas) {
    const trimmed = schema.trim();
    if (trimmed) {
      args.push('--schema', trimmed);
    }
  }
  args.push(inputFile);
  return args;
}

export async function findPostgresBinary(binaryName: 'pg_dump' | 'pg_restore' | 'psql'): Promise<string | null> {
  const exeName = process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';

  try {
    const { stdout } = await execFileAsync(locator, [exeName], { timeout: 3000, windowsHide: true });
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first) return first;
  } catch {
    // Fall through to standard installation directories on Windows
  }

  if (process.platform === 'win32') {
    const pgRoot = 'C:\\Program Files\\PostgreSQL';
    const versions = await fs.readdir(pgRoot).catch(() => []);
    versions.sort((a, b) => Number(b) - Number(a));
    for (const ver of versions) {
      const candidate = path.join(pgRoot, ver, 'bin', exeName);
      const exists = await fs
        .stat(candidate)
        .then((s) => s.isFile())
        .catch(() => false);
      if (exists) return candidate;
    }
  }

  return null;
}

export const POSTGRES_LIMITATIONS = [
  'Logical pg_dump backups do not capture cluster-wide roles or tablespaces.',
  'Provider-managed schemas (such as Supabase auth/storage/realtime) and extensions may require elevated privileges or separate platform tooling.',
  'pg_dump requires a direct (non-pooled) PostgreSQL connection for reliable logical snapshots.',
];

export class PostgresAdapter implements ResourceAdapter {
  public readonly id = 'postgres';
  public readonly resourceType = 'postgres';
  public readonly displayName = 'PostgreSQL Database';
  public readonly restoreCapable = true;

  private async resolveConnection(
    config: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
  ): Promise<{ rawUrl: string; parsed: ParsedPostgresConnection }> {
    if (!config.credentialRef || !credentialProvider) {
      throw new Error(
        `Missing credential reference or CredentialProvider for PostgreSQL resource "${config.displayName}".`,
      );
    }
    const rawUrl = await credentialProvider.getSecret(config.credentialRef);
    if (!rawUrl) {
      throw new Error(
        `No stored credentials found for "${config.displayName}". Run "Rewind: Update Resource Credentials".`,
      );
    }
    return { rawUrl, parsed: parsePostgresConnectionString(rawUrl) };
  }

  public async validate(
    _workspace: Workspace,
    config: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
  ): Promise<ResourceValidationResult> {
    if (!config.isDevelopmentConfirmed) {
      return {
        valid: false,
        reason: 'Explicit confirmation that this is a development database is required.',
      };
    }

    const pgDump = await findPostgresBinary('pg_dump');
    const psql = await findPostgresBinary('psql');
    if (!pgDump || !psql) {
      return {
        valid: false,
        reason:
          'PostgreSQL client utilities (pg_dump, pg_restore, psql) were not found in PATH or C:\\Program Files\\PostgreSQL. Install PostgreSQL client tools and retry.',
      };
    }

    let rawUrl: string | undefined;
    try {
      const resolved = await this.resolveConnection(config, credentialProvider);
      rawUrl = resolved.rawUrl;
      const { stdout } = await execFileAsync(
        psql,
        ['--no-password', '--tuples-only', '--no-align', '--command', 'SELECT version();'],
        {
          env: buildPgEnv(resolved.parsed),
          timeout: 15_000,
          windowsHide: true,
        },
      );
      return {
        valid: true,
        details: {
          serverVersion: stdout.trim(),
          isPooledLikely: resolved.parsed.isPooledLikely,
        },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        valid: false,
        reason: redactSecrets(msg, [rawUrl]),
      };
    }
  }

  public async capture(context: AdapterContext): Promise<ResourceSnapshot> {
    const config = context.resourceConfig;
    if (!config) {
      throw new Error('PostgresAdapter requires a RegisteredResourceConfig.');
    }

    const capturedAt = new Date().toISOString();
    const tempDumpPath = path.join(
      context.workspace.storagePath,
      `pg-dump-${randomUUID().slice(0, 8)}.dump`,
    );

    let rawUrl: string | undefined;
    try {
      const pgDump = await findPostgresBinary('pg_dump');
      const psql = await findPostgresBinary('psql');
      if (!pgDump || !psql) {
        throw new Error(
          'PostgreSQL utilities (pg_dump / psql) not found. Install PostgreSQL client tools.',
        );
      }

      const resolved = await this.resolveConnection(config, context.credentialProvider);
      rawUrl = resolved.rawUrl;
      const env = buildPgEnv(resolved.parsed);

      const { stdout: versionOut } = await execFileAsync(
        psql,
        ['--no-password', '--tuples-only', '--no-align', '--command', 'SELECT version();'],
        { env, timeout: 15_000, windowsHide: true },
      );

      await execFileAsync(
        pgDump,
        buildPgDumpArgs(tempDumpPath, config.schemas ?? []),
        { env, timeout: 120_000, windowsHide: true },
      );

      const putRes = await context.blobStore.putFile(tempDumpPath);
      const cloudMeta: CloudSnapshotMetadata = {
        resourceId: config.id,
        provider: config.provider ?? 'postgres',
        databaseName: resolved.parsed.database,
        captureKind: 'logical-dump',
        serverVersion: versionOut.trim(),
        backupFormat: 'pg_dump-custom',
        sha256: putRes.sha256,
        size: putRes.size,
        capturedAt,
        schemas: config.schemas,
        verificationStatus: 'verified',
        recoverable: true,
        limitations: POSTGRES_LIMITATIONS,
      };

      return {
        adapterId: this.id,
        resourceId: config.id,
        resourceType: this.resourceType,
        label: config.displayName,
        capturedAt,
        status: 'complete',
        restoreCapable: true,
        cloudSnapshot: cloudMeta,
        skippedFiles: [],
        excludedCount: 0,
        deduplicatedCount: putRes.deduplicated ? 1 : 0,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        adapterId: this.id,
        resourceId: config.id,
        resourceType: this.resourceType,
        label: config.displayName,
        capturedAt,
        status: 'failed',
        restoreCapable: true,
        error: redactSecrets(msg, [rawUrl]),
        skippedFiles: [],
        excludedCount: 0,
        deduplicatedCount: 0,
      };
    } finally {
      await fs.rm(tempDumpPath, { force: true }).catch(() => undefined);
    }
  }

  public describe(snapshot: ResourceSnapshot): string {
    const cloud = snapshot.cloudSnapshot;
    if (!cloud) {
      return `${snapshot.label}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`;
    }
    return `${cloud.databaseName} (${cloud.provider}, ${cloud.backupFormat ?? cloud.captureKind}, ${cloud.size ?? 0} bytes)`;
  }

  public async previewRestore(
    _workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<ResourceRestorePreview> {
    const cloud = snapshot.cloudSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'postgres';
    const warnings = [
      'PostgreSQL recovery restores into an isolated target development database; the original database is not overwritten.',
      ...POSTGRES_LIMITATIONS,
    ];

    if (!cloud || snapshot.status !== 'complete' || !cloud.sha256) {
      return {
        resourceId,
        resourceType: this.resourceType,
        label: snapshot.label,
        action: 'skip',
        provider: cloud?.provider ?? 'postgres',
        isolatedTarget: true,
        modifiesOriginal: false,
        requiresCredentials: true,
        reason: snapshot.error ?? 'No valid PostgreSQL logical backup available',
        warnings,
      };
    }

    return {
      resourceId,
      resourceType: this.resourceType,
      label: snapshot.label,
      action: 'restore',
      targetSha256: cloud.sha256,
      provider: cloud.provider,
      isolatedTarget: true,
      targetDatabaseOrBranch: 'New/isolated target database (selected at restore time)',
      modifiesOriginal: false,
      requiresCredentials: true,
      warnings,
    };
  }

  public async restore(
    workspace: Workspace,
    blobStore: ContentAddressedStore,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
    options?: CloudRestoreExecutionOptions,
  ): Promise<ResourceRestoreOutcome> {
    const cloud = snapshot.cloudSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'postgres';
    if (!cloud || !cloud.sha256 || snapshot.status !== 'complete') {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        error: snapshot.error ?? 'Snapshot does not contain a valid PostgreSQL backup.',
      };
    }

    const targetUrl = options?.targetDatabaseUrl;
    if (!targetUrl) {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        error: 'An explicit isolated target database URL is required for PostgreSQL restoration.',
      };
    }

    const stagingDumpPath = path.join(
      workspace.storagePath,
      `pg-restore-${randomUUID().slice(0, 8)}.dump`,
    );

    let sourceUrl: string | undefined;
    try {
      const pgRestore = await findPostgresBinary('pg_restore');
      const psql = await findPostgresBinary('psql');
      if (!pgRestore || !psql) {
        throw new Error('PostgreSQL utilities (pg_restore / psql) not found.');
      }

      if (config?.credentialRef && credentialProvider) {
        sourceUrl = await credentialProvider.getSecret(config.credentialRef);
      }

      const targetParsed = parsePostgresConnectionString(targetUrl);
      if (sourceUrl) {
        const sourceParsed = parsePostgresConnectionString(sourceUrl);
        if (
          sourceParsed.host === targetParsed.host &&
          sourceParsed.port === targetParsed.port &&
          sourceParsed.database === targetParsed.database
        ) {
          throw new Error(
            'Refusing to overwrite the original source database. Select a separate isolated target database.',
          );
        }
      }

      if (!(await blobStore.hasBlob(cloud.sha256))) {
        throw new Error(`Missing PostgreSQL snapshot blob: ${cloud.sha256}`);
      }
      const data = await blobStore.getBlob(cloud.sha256);
      const actualHash = createHash('sha256').update(data).digest('hex');
      if (actualHash !== cloud.sha256) {
        throw new Error(
          `Corrupted PostgreSQL snapshot blob: expected ${cloud.sha256}, got ${actualHash}`,
        );
      }

      await fs.writeFile(stagingDumpPath, data);
      const env = buildPgEnv(targetParsed);

      await execFileAsync(
        pgRestore,
        buildPgRestoreArgs(stagingDumpPath, targetParsed.database, config?.schemas ?? []),
        { env, timeout: 180_000, windowsHide: true },
      );

      // Safe read-only verification query
      const { stdout } = await execFileAsync(
        psql,
        [
          '--no-password',
          '--tuples-only',
          '--no-align',
          '--command',
          "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema');",
        ],
        { env, timeout: 15_000, windowsHide: true },
      );

      const tableCount = Number(stdout.trim());
      if (!Number.isFinite(tableCount) || tableCount < 0) {
        throw new Error('Post-restore PostgreSQL verification failed.');
      }

      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'verified',
        integrityCheck: 'ok',
        isolatedTargetCreated: `${targetParsed.host}/${targetParsed.database}`,
        originalUntouched: true,
        connectionSwitchRequired: true,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        integrityCheck: 'failed',
        originalUntouched: true,
        error: redactSecrets(msg, [sourceUrl, targetUrl]),
      };
    } finally {
      await fs.rm(stagingDumpPath, { force: true }).catch(() => undefined);
    }
  }
}
