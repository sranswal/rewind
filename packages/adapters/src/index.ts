import {
  captureFilesystemSnapshot,
  type AdapterContext,
  type ResourceAdapter,
  type ResourceSnapshot,
} from '@rewind/core';
import { NeonAdapter } from './neonAdapter.js';
import { PostgresAdapter } from './postgresAdapter.js';
import { SqliteAdapter } from './sqliteAdapter.js';

/**
 * Default filesystem resource adapter.
 * Captures eligible workspace files into the SHA-256 content-addressed store.
 */
export class FilesystemAdapter implements ResourceAdapter {
  public readonly id = 'filesystem';
  public readonly resourceType = 'filesystem';
  public readonly displayName = 'Workspace Files';
  public readonly restoreCapable = true;

  public async capture(context: AdapterContext): Promise<ResourceSnapshot> {
    return captureFilesystemSnapshot(context.workspace.rootPath, context.blobStore);
  }
}

/**
 * Registry for Rewind resource adapters (filesystem, SQLite, PostgreSQL, Neon).
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, ResourceAdapter>();

  public register(adapter: ResourceAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  public get(id: string): ResourceAdapter | undefined {
    return this.adapters.get(id);
  }

  public list(): ResourceAdapter[] {
    return Array.from(this.adapters.values());
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new FilesystemAdapter());
  registry.register(new SqliteAdapter());
  registry.register(new PostgresAdapter());
  registry.register(new NeonAdapter());
  return registry;
}

export {
  NEON_LIMITATIONS,
  NeonAdapter,
  NeonApiClient,
  type FetchLike,
  type NeonBranchSummary,
  type NeonDatabaseSummary,
  type NeonProjectSummary,
} from './neonAdapter.js';
export {
  buildPgDumpArgs,
  buildPgEnv,
  buildPgRestoreArgs,
  findPostgresBinary,
  parsePostgresConnectionString,
  POSTGRES_LIMITATIONS,
  PostgresAdapter,
  type ParsedPostgresConnection,
} from './postgresAdapter.js';
export { getSqliteSidecarExclusionPatterns, SqliteAdapter } from './sqliteAdapter.js';
