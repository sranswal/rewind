import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  ContentAddressedStore,
  readJsonFile,
  withFileLock,
  writeJsonAtomic,
} from '@rewind/storage';
import { ExclusionMatcher } from './exclusions.js';
import {
  claimCheckpointRequestRecord,
  createCheckpointRequestRecord,
  listCheckpointRequestRecords,
  loadCheckpointRequestRecord,
  saveCheckpointRequestRecord,
  type DeepCheckpointRequest,
} from './checkpointRequests.js';
import { buildCredentialRef, type CredentialProvider } from './credentials.js';
import { inspectGitState } from './gitMilestones.js';
import {
  computeWorkspaceId,
  getDefaultStorageRoot,
  getWorkspaceStoragePath,
  resolveCanonicalWorkspacePath,
} from './identity.js';
import type {
  Checkpoint,
  CheckpointCoverage,
  CheckpointDiff,
  CheckpointKind,
  CheckpointTrigger,
  CloudProviderType,
  CloudRestoreExecutionOptions,
  DatabaseRestoreAction,
  DeepCheckpointReport,
  FileEntry,
  GitContext,
  ModifiedFileDiff,
  RecoveryPolicy,
  RegisteredResourceConfig,
  ResourceAdapter,
  ResourceJournalStatus,
  ResourceRestoreOutcome,
  ResourceSnapshot,
  ResourceType,
  RestoreJournalEntry,
  RestorePlan,
  RestoreRequest,
  RestoreResult,
  Workspace,
  WorkspaceIndex,
} from './models.js';
import {
  buildRestorePlan,
  computePlanFingerprint,
  executeRestorePlan,
  validateRelativeRestorePath,
  verifyRestoreOnDisk,
} from './restore.js';
import {
  createRestoreRequestRecord,
  listRestoreRequestRecords,
  loadRestoreRequestRecord,
  saveRestoreRequestRecord,
} from './restoreRequests.js';
import {
  captureFilesystemSnapshot,
  detectGitContext,
  scanWorkspaceFiles,
} from './snapshotter.js';

export interface RewindEngineOptions {
  storageRoot?: string;
  adapters?: ResourceAdapter[];
  additionalExclusions?: string[];
  credentialProvider?: CredentialProvider;
}

export interface InitializeWorkspaceOptions {
  name?: string;
  createInitialCheckpoint?: boolean;
}

export interface CreateCheckpointOptions {
  kind?: CheckpointKind;
  coverage?: CheckpointCoverage;
  trigger?: CheckpointTrigger;
  label: string;
  description?: string;
  gitContextOverride?: GitContext;
  selectedResourceIds?: string[];
}

export interface ListCheckpointsOptions {
  limit?: number;
  kind?: CheckpointKind;
}

export interface PreviewRestoreOptions {
  selectedPaths?: string[];
  selectedResourceIds?: string[];
  includeFilesystem?: boolean;
}

export interface RegisterResourceInput {
  resourceType: ResourceType;
  relativePath?: string;
  displayName?: string;
  provider?: CloudProviderType;
  host?: string;
  port?: number;
  databaseName?: string;
  username?: string;
  sslMode?: string;
  schemas?: string[];
  isDevelopmentConfirmed?: boolean;
  recoveryPolicy?: RecoveryPolicy;
  neonProjectId?: string;
  neonBranchId?: string;
  neonBranchName?: string;
  secretValue?: string;
}

export interface WorkspaceStorageStats {
  blobCount: number;
  totalBlobBytes: number;
  checkpointCount: number;
}

export interface AuthorizedWorkspaceEntry {
  workspaceId: string;
  name: string;
  authorizedAt: string;
}

interface StoredGitState {
  headCommit?: string;
  branch?: string;
  updatedAt: string;
}

const WORKSPACE_SCHEMA_VERSION = 1;
const WORKSPACE_ID_PATTERN = /^[a-z0-9-]+-[a-f0-9]{16}$/;
const CHECKPOINT_ID_PATTERN = /^cp-\d{4}-[a-f0-9]{8}$/;
const RESOURCE_ID_PATTERN = /^res-[a-z0-9-]+-[a-f0-9]{8}$/;

export function validateWorkspaceId(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!WORKSPACE_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid workspace ID format: ${workspaceId}`);
  }
  return trimmed;
}

export function validateCheckpointId(checkpointId: string): string {
  const trimmed = checkpointId.trim();
  if (!CHECKPOINT_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid checkpoint ID format: ${checkpointId}`);
  }
  return trimmed;
}

export function validateResourceId(resourceId: string): string {
  const trimmed = resourceId.trim();
  if (!RESOURCE_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid resource ID format: ${resourceId}`);
  }
  return trimmed;
}

export class RewindEngine {
  private readonly storageRoot?: string;
  private readonly adapters: ResourceAdapter[];
  private additionalExclusions: string[];
  private credentialProvider?: CredentialProvider;

  constructor(options: RewindEngineOptions = {}) {
    this.storageRoot = options.storageRoot;
    this.adapters = options.adapters ?? [];
    this.additionalExclusions = options.additionalExclusions ?? [];
    this.credentialProvider = options.credentialProvider;
  }

  public setCredentialProvider(provider: CredentialProvider): void {
    this.credentialProvider = provider;
  }

  public setAdditionalExclusions(patterns: string[]): void {
    this.additionalExclusions = [...patterns];
  }

  private getAdapterByType(resourceType: string): ResourceAdapter | undefined {
    return this.adapters.find((a) => a.resourceType === resourceType);
  }

  private getResolvedStorageRoot(): string {
    return getDefaultStorageRoot(this.storageRoot);
  }

  private authorizedRegistryPath(): string {
    return path.join(this.getResolvedStorageRoot(), 'authorized-workspaces.json');
  }

  private authorizedRegistryLockPath(): string {
    return path.join(this.getResolvedStorageRoot(), '.authorized-workspaces.lock');
  }

  private async resolveWorkspaceStorage(rootPath: string): Promise<{
    canonicalRoot: string;
    workspaceId: string;
    storagePath: string;
  }> {
    const canonicalRoot = await resolveCanonicalWorkspacePath(rootPath);
    const workspaceId = computeWorkspaceId(canonicalRoot);
    const storagePath = getWorkspaceStoragePath(workspaceId, this.storageRoot);
    return { canonicalRoot, workspaceId, storagePath };
  }

  private workspaceFilePath(storagePath: string): string {
    return path.join(storagePath, 'workspace.json');
  }

  private indexFilePath(storagePath: string): string {
    return path.join(storagePath, 'index.json');
  }

  private resourcesFilePath(storagePath: string): string {
    return path.join(storagePath, 'resources.json');
  }

  private gitStateFilePath(storagePath: string): string {
    return path.join(storagePath, 'git-state.json');
  }

  private lockFilePath(storagePath: string): string {
    return path.join(storagePath, '.workspace.lock');
  }

  private checkpointFilePath(storagePath: string, checkpointId: string): string {
    return path.join(storagePath, 'checkpoints', `${checkpointId}.json`);
  }

  private async loadRegisteredResources(workspace: Workspace): Promise<RegisteredResourceConfig[]> {
    const list = await readJsonFile<RegisteredResourceConfig[]>(
      this.resourcesFilePath(workspace.storagePath),
    );
    return Array.isArray(list) ? list : [];
  }

  private async getEffectiveExclusions(workspace: Workspace): Promise<string[]> {
    const resources = await this.loadRegisteredResources(workspace);
    const dbExclusions: string[] = [];
    for (const res of resources) {
      if (res.resourceType === 'sqlite') {
        const norm = res.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (norm) {
          dbExclusions.push(`/${norm}`, `/${norm}-wal`, `/${norm}-shm`, `/${norm}-journal`);
        }
      }
    }
    return [...this.additionalExclusions, ...dbExclusions];
  }

  private async registerAuthorizedWorkspace(workspace: Workspace): Promise<void> {
    await withFileLock(this.authorizedRegistryLockPath(), async () => {
      const registry =
        (await readJsonFile<Record<string, AuthorizedWorkspaceEntry>>(
          this.authorizedRegistryPath(),
        )) ?? {};
      registry[workspace.id] = {
        workspaceId: workspace.id,
        name: workspace.name,
        authorizedAt: workspace.initializedAt,
      };
      await writeJsonAtomic(this.authorizedRegistryPath(), registry);
    });
  }

  public async isWorkspaceAuthorized(workspaceId: string): Promise<boolean> {
    const validId = validateWorkspaceId(workspaceId);
    const storagePath = getWorkspaceStoragePath(validId, this.storageRoot);
    const workspace = await readJsonFile<Workspace>(this.workspaceFilePath(storagePath));
    if (!workspace) {
      return false;
    }

    const registry = await readJsonFile<Record<string, AuthorizedWorkspaceEntry>>(
      this.authorizedRegistryPath(),
    );
    if (registry) {
      return Boolean(registry[validId]);
    }

    return workspace.id === validId;
  }

  public async getAuthorizedWorkspaceById(workspaceId: string): Promise<Workspace> {
    const validId = validateWorkspaceId(workspaceId);
    const authorized = await this.isWorkspaceAuthorized(validId);
    if (!authorized) {
      throw new Error(`Unauthorized or uninitialized workspace: ${validId}`);
    }
    const storagePath = getWorkspaceStoragePath(validId, this.storageRoot);
    const workspace = await readJsonFile<Workspace>(this.workspaceFilePath(storagePath));
    if (!workspace) {
      throw new Error(`Workspace metadata not found: ${validId}`);
    }
    return workspace;
  }

  public async isInitialized(rootPath: string): Promise<boolean> {
    const { storagePath } = await this.resolveWorkspaceStorage(rootPath);
    const workspace = await readJsonFile<Workspace>(this.workspaceFilePath(storagePath));
    return workspace !== null;
  }

  public async getWorkspace(rootPath: string): Promise<Workspace | null> {
    const { storagePath } = await this.resolveWorkspaceStorage(rootPath);
    return readJsonFile<Workspace>(this.workspaceFilePath(storagePath));
  }

  public async initializeWorkspace(
    rootPath: string,
    options: InitializeWorkspaceOptions = {},
  ): Promise<{ workspace: Workspace; initialCheckpoint?: Checkpoint; alreadyInitialized: boolean }> {
    const { canonicalRoot, workspaceId, storagePath } =
      await this.resolveWorkspaceStorage(rootPath);

    return withFileLock(this.lockFilePath(storagePath), async () => {
      const existing = await readJsonFile<Workspace>(this.workspaceFilePath(storagePath));
      if (existing) {
        await this.registerAuthorizedWorkspace(existing);
        return { workspace: existing, alreadyInitialized: true };
      }

      const rootStat = await fs.stat(canonicalRoot).catch(() => null);
      if (!rootStat?.isDirectory()) {
        throw new Error(`Workspace root does not exist or is not a directory: ${canonicalRoot}`);
      }

      const gitState = await inspectGitState(canonicalRoot);

      const workspace: Workspace = {
        id: workspaceId,
        name: options.name?.trim() || path.basename(canonicalRoot),
        rootPath: canonicalRoot,
        storagePath,
        initializedAt: new Date().toISOString(),
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        gitDetected: gitState.isGitRepo,
      };

      await fs.mkdir(path.join(storagePath, 'checkpoints'), { recursive: true });
      await writeJsonAtomic(this.workspaceFilePath(storagePath), workspace);

      const initialIndex: WorkspaceIndex = {
        workspaceId,
        checkpointIds: [],
        lastSequence: 0,
        updatedAt: workspace.initializedAt,
      };
      await writeJsonAtomic(this.indexFilePath(storagePath), initialIndex);
      await this.registerAuthorizedWorkspace(workspace);

      if (gitState.isGitRepo && gitState.context) {
        await writeJsonAtomic(this.gitStateFilePath(storagePath), {
          headCommit: gitState.context.headCommit,
          branch: gitState.context.branch,
          updatedAt: workspace.initializedAt,
        } satisfies StoredGitState);
      }

      let initialCheckpoint: Checkpoint | undefined;
      if (options.createInitialCheckpoint !== false) {
        initialCheckpoint = await this.createCheckpointLocked(workspace, {
          kind: 'major',
          coverage: 'light',
          trigger: 'init',
          label: 'Initial workspace checkpoint',
          description: 'Baseline snapshot captured when Rewind was initialized.',
          gitContextOverride: gitState.context,
        });
      }

      return { workspace, initialCheckpoint, alreadyInitialized: false };
    });
  }

  public async registerResource(
    rootPath: string,
    input: RegisterResourceInput,
  ): Promise<RegisteredResourceConfig> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }

    let normalizedRel = '';
    if (input.resourceType === 'sqlite') {
      if (!input.relativePath) {
        throw new Error('SQLite resource requires a workspace-relative file path.');
      }
      const matcher = await ExclusionMatcher.fromWorkspaceRoot(
        workspace.rootPath,
        this.additionalExclusions,
      );
      normalizedRel = validateRelativeRestorePath(input.relativePath, matcher);
    }

    const resourceId = `res-${input.resourceType}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const credentialRef = input.secretValue
      ? buildCredentialRef(workspace.id, resourceId)
      : undefined;

    if (credentialRef && input.secretValue) {
      if (!this.credentialProvider) {
        throw new Error('CredentialProvider is required to store resource credentials securely.');
      }
      await this.credentialProvider.setSecret(credentialRef, input.secretValue);
    }

    const candidate: RegisteredResourceConfig = {
      id: resourceId,
      resourceType: input.resourceType,
      displayName:
        input.displayName?.trim() ||
        (normalizedRel ? path.posix.basename(normalizedRel) : input.databaseName || input.resourceType),
      relativePath: normalizedRel,
      registeredAt: new Date().toISOString(),
      enabled: true,
      credentialRef,
      provider: input.provider,
      host: input.host,
      port: input.port,
      databaseName: input.databaseName,
      username: input.username,
      sslMode: input.sslMode,
      schemas: input.schemas,
      isDevelopmentConfirmed: input.isDevelopmentConfirmed,
      recoveryPolicy: input.recoveryPolicy ?? (input.resourceType === 'postgres' || input.resourceType === 'neon' ? 'isolated-target-only' : undefined),
      neonProjectId: input.neonProjectId,
      neonBranchId: input.neonBranchId,
      neonBranchName: input.neonBranchName,
    };

    const adapter = this.getAdapterByType(input.resourceType);
    if (!adapter) {
      if (credentialRef && this.credentialProvider) {
        await this.credentialProvider.deleteSecret(credentialRef).catch(() => undefined);
      }
      throw new Error(`No resource adapter registered for type: ${input.resourceType}`);
    }
    if (adapter.validate) {
      const validation = await adapter.validate(workspace, candidate, this.credentialProvider);
      if (!validation.valid) {
        if (credentialRef && this.credentialProvider) {
          await this.credentialProvider.deleteSecret(credentialRef).catch(() => undefined);
        }
        throw new Error(
          validation.reason ?? `Resource validation failed for ${candidate.displayName}`,
        );
      }
    }

    return withFileLock(this.lockFilePath(workspace.storagePath), async () => {
      const existing = await this.loadRegisteredResources(workspace);
      const duplicate = existing.find((r) => {
        if (r.resourceType !== input.resourceType) return false;
        if (input.resourceType === 'sqlite') return r.relativePath === normalizedRel;
        if (input.resourceType === 'neon') {
          return (
            r.neonProjectId === input.neonProjectId &&
            r.neonBranchId === input.neonBranchId &&
            r.databaseName === input.databaseName
          );
        }
        return (
          r.host === input.host &&
          r.port === input.port &&
          r.databaseName === input.databaseName
        );
      });
      if (duplicate) {
        if (credentialRef && this.credentialProvider) {
          await this.credentialProvider.deleteSecret(credentialRef).catch(() => undefined);
        }
        return duplicate;
      }
      const updated = [...existing, candidate];
      await writeJsonAtomic(this.resourcesFilePath(workspace.storagePath), updated);
      return candidate;
    });
  }

  public async listResources(rootPath: string): Promise<RegisteredResourceConfig[]> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) return [];
    return this.loadRegisteredResources(workspace);
  }

  public async listResourcesById(workspaceId: string): Promise<RegisteredResourceConfig[]> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return this.loadRegisteredResources(workspace);
  }

  public async getResourceById(
    workspaceId: string,
    resourceId: string,
  ): Promise<RegisteredResourceConfig | null> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    const validResId = validateResourceId(resourceId);
    const resources = await this.loadRegisteredResources(workspace);
    return resources.find((r) => r.id === validResId) ?? null;
  }

  public async removeResource(rootPath: string, resourceId: string): Promise<boolean> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const validResId = validateResourceId(resourceId);
    return withFileLock(this.lockFilePath(workspace.storagePath), async () => {
      const existing = await this.loadRegisteredResources(workspace);
      const filtered = existing.filter((r) => r.id !== validResId);
      if (filtered.length === existing.length) {
        return false;
      }
      await writeJsonAtomic(this.resourcesFilePath(workspace.storagePath), filtered);
      return true;
    });
  }

  private async readOrRebuildIndex(workspace: Workspace, persistRebuild = true): Promise<WorkspaceIndex> {
    let existing: WorkspaceIndex | null = null;
    try {
      const loaded = await readJsonFile<WorkspaceIndex>(this.indexFilePath(workspace.storagePath));
      if (loaded && Array.isArray(loaded.checkpointIds)) {
        existing = loaded;
      }
    } catch {
      existing = null;
    }

    const checkpointsDir = path.join(workspace.storagePath, 'checkpoints');
    const dirEntries = await fs.readdir(checkpointsDir).catch(() => []);

    const manifestIds: string[] = [];
    for (const file of dirEntries) {
      if (file.includes('.tmp-')) {
        await fs.rm(path.join(checkpointsDir, file), { force: true }).catch(() => undefined);
        continue;
      }
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (CHECKPOINT_ID_PATTERN.test(id)) {
        manifestIds.push(id);
      }
    }

    if (
      existing &&
      existing.checkpointIds.length === manifestIds.length &&
      manifestIds.every((id) => existing!.checkpointIds.includes(id))
    ) {
      return existing;
    }

    const loadedCheckpoints: Checkpoint[] = [];
    for (const id of manifestIds) {
      const cp = await readJsonFile<Checkpoint>(
        this.checkpointFilePath(workspace.storagePath, id),
      ).catch(() => null);
      if (cp && cp.workspaceId === workspace.id) {
        loadedCheckpoints.push(cp);
      }
    }

    loadedCheckpoints.sort((a, b) => b.sequence - a.sequence);
    const rebuilt: WorkspaceIndex = {
      workspaceId: workspace.id,
      checkpointIds: loadedCheckpoints.map((cp) => cp.id),
      lastSequence: loadedCheckpoints[0]?.sequence ?? 0,
      updatedAt: new Date().toISOString(),
    };
    if (persistRebuild) {
      await writeJsonAtomic(this.indexFilePath(workspace.storagePath), rebuilt);
    }
    return rebuilt;
  }

  private async createCheckpointLocked(
    workspace: Workspace,
    options: CreateCheckpointOptions,
  ): Promise<Checkpoint> {
    const index = await this.readOrRebuildIndex(workspace);
    const coverage: CheckpointCoverage = options.coverage ?? 'light';
    const effectiveExclusions = await this.getEffectiveExclusions(workspace);
    const blobStore = new ContentAddressedStore(workspace.storagePath);
    const resources: ResourceSnapshot[] = [];

    // 1. Always capture workspace filesystem (excluding registered SQLite DBs & sidecars)
    const fsSnapshot = await captureFilesystemSnapshot(
      workspace.rootPath,
      blobStore,
      effectiveExclusions,
    );
    fsSnapshot.resourceId = 'filesystem';
    fsSnapshot.restoreCapable = true;
    resources.push(fsSnapshot);

    // 2. If Deep coverage, capture all enabled registered resources
    let deepReport: DeepCheckpointReport | undefined;
    if (coverage === 'deep') {
      const registered = await this.loadRegisteredResources(workspace);
      const requestedResources: string[] = ['filesystem'];
      const capturedResources: string[] = fsSnapshot.status === 'complete' ? ['filesystem'] : [];
      const skippedResources: string[] = [];
      const failedResources: Array<{ resourceId: string; error: string }> = [];

      if (fsSnapshot.status !== 'complete') {
        failedResources.push({
          resourceId: 'filesystem',
          error: `Filesystem capture was ${fsSnapshot.status} (${fsSnapshot.skippedFiles.length} skipped)`,
        });
      }

      const selectedSet = options.selectedResourceIds
        ? new Set(options.selectedResourceIds)
        : null;

      for (const resConfig of registered) {
        if (!resConfig.enabled || (selectedSet && !selectedSet.has(resConfig.id))) {
          skippedResources.push(resConfig.id);
          continue;
        }
        requestedResources.push(resConfig.id);
        const adapter = this.getAdapterByType(resConfig.resourceType);
        if (!adapter) {
          const err = `Missing adapter for resource type "${resConfig.resourceType}"`;
          failedResources.push({ resourceId: resConfig.id, error: err });
          resources.push({
            adapterId: resConfig.resourceType,
            resourceId: resConfig.id,
            resourceType: resConfig.resourceType,
            label: resConfig.displayName,
            capturedAt: new Date().toISOString(),
            status: 'failed',
            error: err,
            skippedFiles: [],
            excludedCount: 0,
            deduplicatedCount: 0,
          });
          continue;
        }

        const snapshot = await adapter.capture({
          workspace,
          blobStore,
          resourceConfig: resConfig,
          credentialProvider: this.credentialProvider,
        });
        resources.push(snapshot);
        if (snapshot.status === 'complete') {
          capturedResources.push(resConfig.id);
        } else {
          failedResources.push({
            resourceId: resConfig.id,
            error: snapshot.error ?? `Capture status: ${snapshot.status}`,
          });
        }
      }

      deepReport = {
        requestedResources,
        capturedResources,
        skippedResources,
        failedResources,
        consistencyNote:
          'Filesystem and database captures are coordinated within one checkpoint, not globally atomic across resources.',
      };
    }

    const sequence = index.lastSequence + 1;
    const parentCheckpointId = index.checkpointIds[0];
    const checkpointId = `cp-${String(sequence).padStart(4, '0')}-${randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();

    let fileCount = 0;
    let totalBytes = 0;
    let skippedCount = 0;
    let excludedCount = 0;
    let deduplicatedCount = 0;
    let databaseCount = 0;
    let cloudDatabaseCount = 0;
    let hasPartialOrFailed = false;

    for (const resource of resources) {
      if (resource.manifest) {
        fileCount += resource.manifest.totalFiles;
        totalBytes += resource.manifest.totalBytes;
      }
      if (resource.databaseSnapshot) {
        databaseCount += 1;
        totalBytes += resource.databaseSnapshot.size;
      }
      if (resource.cloudSnapshot) {
        cloudDatabaseCount += 1;
        totalBytes += resource.cloudSnapshot.size ?? 0;
      }
      skippedCount += resource.skippedFiles.length;
      excludedCount += resource.excludedCount;
      deduplicatedCount += resource.deduplicatedCount;
      if (resource.status !== 'complete') {
        hasPartialOrFailed = true;
      }
    }

    const gitContext = options.gitContextOverride ?? (await detectGitContext(workspace.rootPath));

    const checkpoint: Checkpoint = {
      id: checkpointId,
      workspaceId: workspace.id,
      sequence,
      kind: options.kind ?? 'minor',
      coverage,
      trigger: options.trigger ?? 'manual',
      label: options.label.trim() || `Checkpoint #${sequence}`,
      description: options.description,
      createdAt,
      parentCheckpointId,
      status: hasPartialOrFailed || skippedCount > 0 ? 'partial' : 'complete',
      resources,
      summary: {
        fileCount,
        totalBytes,
        skippedCount,
        excludedCount,
        deduplicatedCount,
        databaseCount,
        cloudDatabaseCount,
      },
      deepReport,
      gitContext,
    };

    await writeJsonAtomic(this.checkpointFilePath(workspace.storagePath, checkpoint.id), checkpoint);

    const updatedIndex: WorkspaceIndex = {
      workspaceId: workspace.id,
      checkpointIds: [checkpoint.id, ...index.checkpointIds],
      lastSequence: sequence,
      updatedAt: createdAt,
    };
    await writeJsonAtomic(this.indexFilePath(workspace.storagePath), updatedIndex);

    return checkpoint;
  }

  public async createCheckpoint(
    rootPath: string,
    options: CreateCheckpointOptions,
  ): Promise<Checkpoint> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    return withFileLock(this.lockFilePath(workspace.storagePath), () =>
      this.createCheckpointLocked(workspace, options),
    );
  }

  public async createCheckpointIfChanged(
    rootPath: string,
    options: CreateCheckpointOptions,
  ): Promise<Checkpoint | null> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }

    return withFileLock(this.lockFilePath(workspace.storagePath), async () => {
      const index = await this.readOrRebuildIndex(workspace);
      const latestId = index.checkpointIds[0];
      if (latestId && (options.coverage ?? 'light') === 'light') {
        const latest = await readJsonFile<Checkpoint>(
          this.checkpointFilePath(workspace.storagePath, latestId),
        ).catch(() => null);
        if (latest) {
          const effectiveExclusions = await this.getEffectiveExclusions(workspace);
          const prevEntries = collectFilesystemEntries(latest);
          const scan = await scanWorkspaceFiles(workspace.rootPath, effectiveExclusions);
          if (manifestsEqual(prevEntries, scan.entries) && scan.skippedFiles.length === 0) {
            return null;
          }
        }
      }
      return this.createCheckpointLocked(workspace, options);
    });
  }

  public async createCheckpointById(
    workspaceId: string,
    options: CreateCheckpointOptions,
  ): Promise<Checkpoint> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return withFileLock(this.lockFilePath(workspace.storagePath), () =>
      this.createCheckpointLocked(workspace, options),
    );
  }

  public async syncGitMilestone(rootPath: string): Promise<Checkpoint | null> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      return null;
    }

    const observed = await inspectGitState(workspace.rootPath);
    if (!observed.isGitRepo || !observed.context?.headCommit) {
      return null;
    }

    const headCommit = observed.context.headCommit;
    const branch = observed.context.branch;

    return withFileLock(this.lockFilePath(workspace.storagePath), async () => {
      const prev = await readJsonFile<StoredGitState>(this.gitStateFilePath(workspace.storagePath));

      if (prev?.headCommit === headCommit) {
        if (prev.branch !== branch) {
          await writeJsonAtomic(this.gitStateFilePath(workspace.storagePath), {
            headCommit,
            branch,
            updatedAt: new Date().toISOString(),
          } satisfies StoredGitState);
        }
        return null;
      }

      const isMerge = Boolean(observed.context?.isMerge);
      const subject = observed.context?.commitMessage || headCommit.slice(0, 7);
      const label = isMerge ? `Merge: ${subject}` : `Commit: ${subject}`;
      const dirtyNote =
        observed.context?.treeMatchesWorkspace === false
          ? ' Workspace contained uncommitted changes at capture time.'
          : '';

      const checkpoint = await this.createCheckpointLocked(workspace, {
        kind: 'major',
        coverage: 'light',
        trigger: isMerge ? 'git-merge' : 'git-commit',
        label,
        description: `Git ${isMerge ? 'merge' : 'commit'} ${headCommit.slice(0, 7)}${branch ? ` on ${branch}` : ''}.${dirtyNote}`,
        gitContextOverride: observed.context,
      });

      await writeJsonAtomic(this.gitStateFilePath(workspace.storagePath), {
        headCommit,
        branch,
        updatedAt: checkpoint.createdAt,
      } satisfies StoredGitState);

      return checkpoint;
    });
  }

  private async listCheckpointsForWorkspace(
    workspace: Workspace,
    options: ListCheckpointsOptions = {},
  ): Promise<Checkpoint[]> {
    const index = await this.readOrRebuildIndex(workspace, false);
    const checkpoints: Checkpoint[] = [];
    for (const id of index.checkpointIds) {
      const cp = await readJsonFile<Checkpoint>(
        this.checkpointFilePath(workspace.storagePath, id),
      ).catch(() => null);
      if (!cp) continue;
      if (options.kind && cp.kind !== options.kind) continue;
      checkpoints.push(cp);
      if (options.limit && checkpoints.length >= options.limit) {
        break;
      }
    }
    return checkpoints;
  }

  public async listCheckpoints(
    rootPath: string,
    options: ListCheckpointsOptions = {},
  ): Promise<Checkpoint[]> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      return [];
    }
    return this.listCheckpointsForWorkspace(workspace, options);
  }

  public async listCheckpointsById(
    workspaceId: string,
    options: ListCheckpointsOptions = {},
  ): Promise<Checkpoint[]> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return this.listCheckpointsForWorkspace(workspace, options);
  }

  public async getCheckpoint(rootPath: string, checkpointId: string): Promise<Checkpoint | null> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      return null;
    }
    const validCpId = validateCheckpointId(checkpointId);
    return readJsonFile<Checkpoint>(this.checkpointFilePath(workspace.storagePath, validCpId));
  }

  public async getCheckpointById(
    workspaceId: string,
    checkpointId: string,
  ): Promise<Checkpoint | null> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    const validCpId = validateCheckpointId(checkpointId);
    return readJsonFile<Checkpoint>(this.checkpointFilePath(workspace.storagePath, validCpId));
  }

  public async readCheckpointFileBlob(
    rootPath: string,
    checkpointId: string,
    relativePath: string,
  ): Promise<Buffer | null> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) return null;
    const cp = await this.getCheckpoint(rootPath, checkpointId);
    if (!cp) return null;
    const entries = collectFilesystemEntries(cp);
    const entry = entries[relativePath];
    if (!entry) return null;
    const blobStore = new ContentAddressedStore(workspace.storagePath);
    return blobStore.getBlob(entry.sha256);
  }

  private compareLoadedCheckpoints(
    fromCp: Checkpoint,
    toCp: Checkpoint,
  ): CheckpointDiff {
    const fromEntries = collectFilesystemEntries(fromCp);
    const toEntries = collectFilesystemEntries(toCp);

    const added: FileEntry[] = [];
    const modified: ModifiedFileDiff[] = [];
    const deleted: FileEntry[] = [];
    let unchangedCount = 0;

    for (const [relPath, afterEntry] of Object.entries(toEntries)) {
      const beforeEntry = fromEntries[relPath];
      if (!beforeEntry) {
        added.push(afterEntry);
      } else if (beforeEntry.sha256 !== afterEntry.sha256) {
        modified.push({
          relativePath: relPath,
          before: beforeEntry,
          after: afterEntry,
        });
      } else {
        unchangedCount += 1;
      }
    }

    for (const [relPath, beforeEntry] of Object.entries(fromEntries)) {
      if (!toEntries[relPath]) {
        deleted.push(beforeEntry);
      }
    }

    added.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    modified.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    deleted.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    return {
      fromCheckpointId: fromCp.id,
      toCheckpointId: toCp.id,
      added,
      modified,
      deleted,
      unchangedCount,
    };
  }

  public async compareCheckpoints(
    rootPath: string,
    fromCheckpointId: string,
    toCheckpointId: string,
  ): Promise<CheckpointDiff> {
    const [fromCp, toCp] = await Promise.all([
      this.getCheckpoint(rootPath, fromCheckpointId),
      this.getCheckpoint(rootPath, toCheckpointId),
    ]);

    if (!fromCp) {
      throw new Error(`Checkpoint not found: ${fromCheckpointId}`);
    }
    if (!toCp) {
      throw new Error(`Checkpoint not found: ${toCheckpointId}`);
    }

    return this.compareLoadedCheckpoints(fromCp, toCp);
  }

  public async compareCheckpointsById(
    workspaceId: string,
    fromCheckpointId: string,
    toCheckpointId: string,
  ): Promise<CheckpointDiff> {
    const [fromCp, toCp] = await Promise.all([
      this.getCheckpointById(workspaceId, fromCheckpointId),
      this.getCheckpointById(workspaceId, toCheckpointId),
    ]);

    if (!fromCp) {
      throw new Error(`Checkpoint not found: ${fromCheckpointId}`);
    }
    if (!toCp) {
      throw new Error(`Checkpoint not found: ${toCheckpointId}`);
    }

    return this.compareLoadedCheckpoints(fromCp, toCp);
  }

  public async previewRestore(
    rootPath: string,
    checkpointId: string,
    optionsOrPaths?: string[] | PreviewRestoreOptions,
  ): Promise<RestorePlan> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    return this.previewRestoreById(workspace.id, checkpointId, optionsOrPaths);
  }

  public async previewRestoreById(
    workspaceId: string,
    checkpointId: string,
    optionsOrPaths?: string[] | PreviewRestoreOptions,
  ): Promise<RestorePlan> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    const validCpId = validateCheckpointId(checkpointId);
    const targetCheckpoint = await readJsonFile<Checkpoint>(
      this.checkpointFilePath(workspace.storagePath, validCpId),
    );
    if (!targetCheckpoint) {
      throw new Error(`Checkpoint not found: ${validCpId}`);
    }

    const opts: PreviewRestoreOptions = Array.isArray(optionsOrPaths)
      ? { selectedPaths: optionsOrPaths, includeFilesystem: true, selectedResourceIds: [] }
      : (optionsOrPaths ?? {});

    const includeFilesystem = opts.includeFilesystem !== false;
    const effectiveExclusions = await this.getEffectiveExclusions(workspace);

    let plan: RestorePlan;
    if (includeFilesystem) {
      plan = await buildRestorePlan(
        workspace,
        targetCheckpoint,
        opts.selectedPaths,
        effectiveExclusions,
      );
    } else {
      plan = {
        planId: `plan-${randomUUID().slice(0, 12)}`,
        checkpointId: targetCheckpoint.id,
        workspaceId: workspace.id,
        createdAt: new Date().toISOString(),
        planFingerprint: '',
        selectedPaths: opts.selectedPaths,
        includeFilesystem: false,
        expectedCurrentHashes: {},
        actions: [],
        summary: { createCount: 0, overwriteCount: 0, deleteCount: 0, skipCount: 0 },
        warnings: [],
      };
    }

    // Add coordinated database & cloud restoration actions when applicable
    const dbSnapshots = targetCheckpoint.resources.filter(
      (r) => r.resourceType !== 'filesystem' && (r.databaseSnapshot || r.cloudSnapshot),
    );
    const selectedResSet = opts.selectedResourceIds ? new Set(opts.selectedResourceIds) : null;
    const registered = await this.loadRegisteredResources(workspace);
    const databaseActions: DatabaseRestoreAction[] = [];

    for (const snap of dbSnapshots) {
      const resId =
        snap.resourceId ?? snap.databaseSnapshot?.resourceId ?? snap.cloudSnapshot!.resourceId;
      if (selectedResSet && !selectedResSet.has(resId)) {
        continue;
      }
      if (opts.selectedPaths && !opts.selectedResourceIds) {
        continue;
      }

      const config = registered.find((r) => r.id === resId);
      const fallbackRel =
        snap.databaseSnapshot?.relativePath ?? snap.cloudSnapshot?.databaseName ?? '';
      if (!config) {
        databaseActions.push({
          resourceId: resId,
          displayName: snap.label,
          relativePath: fallbackRel,
          type: 'skip',
          targetSha256: snap.databaseSnapshot?.sha256 ?? snap.cloudSnapshot?.sha256,
          provider: snap.cloudSnapshot?.provider,
          modifiesOriginal: !snap.cloudSnapshot,
          requiresCredentials: Boolean(snap.cloudSnapshot),
          reason: 'Resource is no longer registered in workspace',
        });
        plan.warnings.push(`Database resource "${snap.label}" (${resId}) is not registered; skipping.`);
        continue;
      }

      const adapter = this.getAdapterByType(snap.resourceType);
      if (!adapter?.previewRestore) {
        databaseActions.push({
          resourceId: resId,
          displayName: snap.label,
          relativePath: config.relativePath,
          type: 'skip',
          modifiesOriginal: !snap.cloudSnapshot,
          requiresCredentials: Boolean(snap.cloudSnapshot),
          reason: `Adapter "${snap.resourceType}" does not support restoration`,
        });
        continue;
      }

      const preview = await adapter.previewRestore(workspace, snap, config);
      for (const w of preview.warnings) {
        if (!plan.warnings.includes(w)) plan.warnings.push(w);
      }
      databaseActions.push({
        resourceId: resId,
        displayName: snap.label,
        relativePath: config.relativePath || config.databaseName || snap.label,
        type: preview.action,
        targetSha256: preview.targetSha256,
        currentSha256: preview.currentSha256,
        provider: preview.provider,
        isolatedTarget: preview.isolatedTarget,
        targetDatabaseOrBranch: preview.targetDatabaseOrBranch,
        modifiesOriginal: preview.modifiesOriginal ?? !snap.cloudSnapshot,
        requiresCredentials: preview.requiresCredentials ?? Boolean(snap.cloudSnapshot),
        estimatedCostNote: preview.estimatedCostNote,
        expired: preview.expired,
        reason: preview.reason,
      });
    }

    const dbRestoreCount = databaseActions.filter((d) => d.type === 'restore').length;
    plan.includeFilesystem = includeFilesystem;
    plan.selectedResourceIds = opts.selectedResourceIds;
    plan.databaseActions = databaseActions;
    plan.summary.databaseRestoreCount = dbRestoreCount;
    plan.planFingerprint = computePlanFingerprint(
      workspace.id,
      targetCheckpoint.id,
      plan.actions,
      plan.expectedCurrentHashes,
      databaseActions,
      includeFilesystem,
    );

    return plan;
  }

  public async applyRestore(
    rootPath: string,
    plan: RestorePlan,
    options: {
      approved: boolean;
      cloudOptions?: Record<string, CloudRestoreExecutionOptions>;
    },
  ): Promise<RestoreResult> {
    if (!options.approved) {
      throw new Error('Explicit user approval is required before applying a restore plan.');
    }
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const authorized = await this.getAuthorizedWorkspaceById(workspace.id);
    const targetCp = await this.getCheckpointById(authorized.id, plan.checkpointId);
    if (!targetCp) {
      throw new Error(`Target checkpoint not found: ${plan.checkpointId}`);
    }

    const effectiveExclusions = await this.getEffectiveExclusions(authorized);
    const dbActions = (plan.databaseActions ?? []).filter((d) => d.type === 'restore');
    const hasDbOps = dbActions.length > 0;
    const includeFs = plan.includeFilesystem !== false && plan.actions.some((a) => a.type !== 'skip');

    return withFileLock(this.lockFilePath(authorized.storagePath), async () => {
      // If filesystem-only, reuse executeRestorePlan directly
      if (!hasDbOps) {
        return executeRestorePlan(
          authorized,
          plan,
          () =>
            this.createCheckpointLocked(authorized, {
              kind: 'minor',
              coverage: 'light',
              trigger: 'safety',
              label: 'Pre-restore safety checkpoint',
              description: `Automatic safety backup before restoring to ${targetCp.id} (${targetCp.label}).`,
            }),
          (safetyCheckpointId) =>
            this.createCheckpointLocked(authorized, {
              kind: 'minor',
              coverage: 'light',
              trigger: 'restore',
              label: `Restored: ${targetCp.label}`,
              description: `Restored workspace from ${targetCp.id}. Safety backup: ${safetyCheckpointId}.`,
            }),
          effectiveExclusions,
        );
      }

      // Coordinated multi-resource restoration (filesystem + databases)
      // 1. Create a Deep pre-restore safety checkpoint covering all affected resources
      const safetyCp = await this.createCheckpointLocked(authorized, {
        kind: 'minor',
        coverage: 'deep',
        trigger: 'safety',
        label: 'Pre-restore safety checkpoint (Deep)',
        description: `Automatic multi-resource safety backup before restoring to ${targetCp.id}.`,
      });

      // Verify every in-place mutated DB resource was captured cleanly in the safety checkpoint
      for (const dbAct of dbActions) {
        if (dbAct.modifiesOriginal === false || dbAct.isolatedTarget) {
          continue; // Isolated cloud target creation does not mutate the original database
        }
        const safetySnap = safetyCp.resources.find((r) => r.resourceId === dbAct.resourceId);
        if (!safetySnap || safetySnap.status !== 'complete') {
          throw new Error(
            `Safety checkpoint failed to capture database "${dbAct.displayName}" (${safetySnap?.error ?? 'missing'}); aborting multi-resource restore.`,
          );
        }
      }

      const restoreId = `restore-${randomUUID().slice(0, 12)}`;
      const journalPath = path.join(authorized.storagePath, 'restores', `${restoreId}.json`);
      const perResourceStatus: Record<string, ResourceJournalStatus> = {};
      if (includeFs) perResourceStatus.filesystem = 'pending';
      for (const dbAct of dbActions) {
        perResourceStatus[dbAct.resourceId] = 'pending';
      }

      const journal: RestoreJournalEntry = {
        restoreId,
        workspaceId: authorized.id,
        checkpointId: plan.checkpointId,
        safetyCheckpointId: safetyCp.id,
        planFingerprint: plan.planFingerprint,
        startedAt: new Date().toISOString(),
        status: 'in-progress',
        plannedActions: plan.actions.filter((a) => a.type !== 'skip'),
        completedPaths: [],
        failedActions: [],
        databaseActions: dbActions,
        databaseResults: [],
        perResourceStatus,
      };
      await writeJsonAtomic(journalPath, journal);

      // 2. Restore filesystem if included
      let fsResult: RestoreResult | undefined;
      if (includeFs) {
        perResourceStatus.filesystem = 'in-progress';
        try {
          fsResult = await executeRestorePlan(
            authorized,
            plan,
            async () => safetyCp,
            async () => safetyCp, // Post-restore checkpoint created once at end of coordinated restore
            effectiveExclusions,
          );
          journal.completedPaths = fsResult.completedPaths;
          journal.failedActions = fsResult.failedActions;
          perResourceStatus.filesystem =
            fsResult.status === 'succeeded'
              ? 'verified'
              : fsResult.status === 'partial'
                ? 'partially-restored'
                : 'failed';
        } catch (error) {
          perResourceStatus.filesystem = 'failed';
          journal.failedActions.push({
            relativePath: '.',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // 3. Restore each selected database resource
      const blobStore = new ContentAddressedStore(authorized.storagePath);
      const registered = await this.loadRegisteredResources(authorized);
      const databaseResults: ResourceRestoreOutcome[] = [];

      for (const dbAct of dbActions) {
        perResourceStatus[dbAct.resourceId] = 'in-progress';
        const snap = targetCp.resources.find((r) => r.resourceId === dbAct.resourceId);
        const config = registered.find((r) => r.id === dbAct.resourceId);
        const adapter = snap ? this.getAdapterByType(snap.resourceType) : undefined;

        if (!snap || !config || !adapter?.restore) {
          const outcome: ResourceRestoreOutcome = {
            resourceId: dbAct.resourceId,
            resourceType: snap?.resourceType ?? 'sqlite',
            status: 'failed',
            error: 'Missing snapshot, resource registration, or restore-capable adapter.',
          };
          databaseResults.push(outcome);
          perResourceStatus[dbAct.resourceId] = 'failed';
          continue;
        }

        const outcome = await adapter.restore(
          authorized,
          blobStore,
          snap,
          config,
          this.credentialProvider,
          options.cloudOptions?.[dbAct.resourceId],
        );
        databaseResults.push(outcome);
        perResourceStatus[dbAct.resourceId] =
          outcome.status === 'verified' || outcome.status === 'completed'
            ? 'verified'
            : 'failed';
      }

      const anySuccess =
        journal.completedPaths.length > 0 ||
        databaseResults.some((d) => d.status === 'verified' || d.status === 'completed');
      const anyFailure =
        journal.failedActions.length > 0 ||
        databaseResults.some((d) => d.status === 'failed');

      let finalStatus: RestoreResult['status'];
      let verificationStatus: RestoreResult['verificationStatus'];
      if (!anyFailure && anySuccess) {
        finalStatus = 'succeeded';
        verificationStatus = 'verified';
      } else if (anySuccess) {
        finalStatus = 'partial';
        verificationStatus = 'partial';
      } else {
        finalStatus = 'failed';
        verificationStatus = 'failed';
      }

      let postRestoreCheckpointId: string | undefined;
      if (anySuccess) {
        const postCp = await this.createCheckpointLocked(authorized, {
          kind: 'minor',
          coverage: 'deep',
          trigger: 'restore',
          label: `Restored: ${targetCp.label}`,
          description: `Coordinated restore from ${targetCp.id}. Safety backup: ${safetyCp.id}.`,
        });
        postRestoreCheckpointId = postCp.id;
      }

      journal.completedAt = new Date().toISOString();
      journal.status = finalStatus;
      journal.verificationStatus = verificationStatus;
      journal.databaseResults = databaseResults;
      journal.postRestoreCheckpointId = postRestoreCheckpointId;
      await writeJsonAtomic(journalPath, journal);

      return {
        restoreId,
        checkpointId: plan.checkpointId,
        safetyCheckpointId: safetyCp.id,
        postRestoreCheckpointId,
        executedAt: journal.completedAt,
        status: finalStatus,
        verificationStatus,
        plannedCount: journal.plannedActions.length + dbActions.length,
        appliedCount:
          journal.completedPaths.length +
          databaseResults.filter((d) => d.status === 'verified' || d.status === 'completed').length,
        completedPaths: journal.completedPaths,
        failedActions: journal.failedActions,
        databaseResults,
        perResourceStatus,
      };
    });
  }

  public async verifyRestore(
    rootPath: string,
    plan: RestorePlan,
    completedPaths: string[],
  ): Promise<'verified' | 'partial' | 'failed'> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    return verifyRestoreOnDisk(workspace, plan, completedPaths);
  }

  public async createCheckpointRequestById(
    workspaceId: string,
    params: {
      label: string;
      kind?: CheckpointKind;
      reason: string;
      selectedResourceIds?: string[];
    },
    ttlMs?: number,
  ): Promise<DeepCheckpointRequest> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return createCheckpointRequestRecord(
      workspace,
      {
        label: params.label,
        kind: params.kind ?? 'minor',
        reason: params.reason,
        selectedResourceIds: params.selectedResourceIds,
      },
      ttlMs,
    );
  }

  public async getCheckpointRequestById(
    workspaceId: string,
    requestId: string,
  ): Promise<DeepCheckpointRequest | null> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return loadCheckpointRequestRecord(workspace, requestId);
  }

  public async listPendingCheckpointRequests(rootPath: string): Promise<DeepCheckpointRequest[]> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) return [];
    return listCheckpointRequestRecords(workspace, 'pending');
  }

  public async approveCheckpointRequest(
    rootPath: string,
    requestId: string,
  ): Promise<{ request: DeepCheckpointRequest; checkpoint: Checkpoint }> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const req = await claimCheckpointRequestRecord(workspace, requestId);
    try {
      const checkpoint = await this.createCheckpoint(rootPath, {
        kind: req.kind,
        coverage: 'deep',
        trigger: 'agent',
        label: req.label,
        description: `Approved agent Deep checkpoint request (${req.requestId}): ${req.reason}`,
        selectedResourceIds: req.selectedResourceIds,
      });
      req.status = 'completed';
      req.resolvedAt = new Date().toISOString();
      req.checkpointId = checkpoint.id;
      await saveCheckpointRequestRecord(workspace, req);
      return { request: req, checkpoint };
    } catch (error) {
      req.status = 'failed';
      req.resolvedAt = new Date().toISOString();
      req.error = error instanceof Error ? error.message : String(error);
      await saveCheckpointRequestRecord(workspace, req);
      throw error;
    }
  }

  public async rejectCheckpointRequest(
    rootPath: string,
    requestId: string,
    reason?: string,
  ): Promise<DeepCheckpointRequest> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const req = await loadCheckpointRequestRecord(workspace, requestId);
    if (!req) {
      throw new Error(`Checkpoint request not found: ${requestId}`);
    }
    if (req.status !== 'pending') {
      throw new Error(`Checkpoint request ${requestId} is no longer pending (status: ${req.status}).`);
    }
    req.status = 'rejected';
    req.resolvedAt = new Date().toISOString();
    if (reason) req.error = reason;
    await saveCheckpointRequestRecord(workspace, req);
    return req;
  }

  public async createRestoreRequestById(
    workspaceId: string,
    checkpointId: string,
    reason: string,
    optionsOrPaths?: string[] | PreviewRestoreOptions,
    ttlMs?: number,
  ): Promise<RestoreRequest> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    const plan = await this.previewRestoreById(workspace.id, checkpointId, optionsOrPaths);
    const req = await createRestoreRequestRecord(workspace, plan, reason, ttlMs);
    if (!Array.isArray(optionsOrPaths) && optionsOrPaths) {
      req.selectedResourceIds = optionsOrPaths.selectedResourceIds;
      req.includeFilesystem = optionsOrPaths.includeFilesystem;
      await saveRestoreRequestRecord(workspace, req);
    }
    return req;
  }

  public async getRestoreRequestById(
    workspaceId: string,
    requestId: string,
  ): Promise<RestoreRequest | null> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return loadRestoreRequestRecord(workspace, requestId);
  }

  public async listPendingRestoreRequests(rootPath: string): Promise<RestoreRequest[]> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) return [];
    return listRestoreRequestRecords(workspace, 'pending');
  }

  public async approveRestoreRequest(
    rootPath: string,
    requestId: string,
  ): Promise<{ request: RestoreRequest; result: RestoreResult }> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const req = await loadRestoreRequestRecord(workspace, requestId);
    if (!req) {
      throw new Error(`Restore request not found: ${requestId}`);
    }
    if (req.status !== 'pending') {
      throw new Error(`Restore request ${requestId} is no longer pending (status: ${req.status}).`);
    }

    const freshPlan = await this.previewRestore(rootPath, req.checkpointId, {
      selectedPaths: req.selectedPaths,
      selectedResourceIds: req.selectedResourceIds,
      includeFilesystem: req.includeFilesystem,
    });
    if (freshPlan.planFingerprint !== req.planFingerprint) {
      req.status = 'failed';
      req.resolvedAt = new Date().toISOString();
      req.error = 'Workspace or database state changed since the restore request was created; plan fingerprint is stale.';
      await saveRestoreRequestRecord(workspace, req);
      throw new Error(req.error);
    }

    try {
      const result = await this.applyRestore(rootPath, freshPlan, { approved: true });
      req.status = result.status === 'failed' ? 'failed' : 'completed';
      req.resolvedAt = new Date().toISOString();
      req.restoreId = result.restoreId;
      await saveRestoreRequestRecord(workspace, req);
      return { request: req, result };
    } catch (error) {
      req.status = 'failed';
      req.resolvedAt = new Date().toISOString();
      req.error = error instanceof Error ? error.message : String(error);
      await saveRestoreRequestRecord(workspace, req);
      throw error;
    }
  }

  public async rejectRestoreRequest(
    rootPath: string,
    requestId: string,
    reason?: string,
  ): Promise<RestoreRequest> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      throw new Error(`Workspace is not initialized for Rewind: ${rootPath}`);
    }
    const req = await loadRestoreRequestRecord(workspace, requestId);
    if (!req) {
      throw new Error(`Restore request not found: ${requestId}`);
    }
    if (req.status !== 'pending') {
      throw new Error(`Restore request ${requestId} is no longer pending (status: ${req.status}).`);
    }
    req.status = 'rejected';
    req.resolvedAt = new Date().toISOString();
    if (reason) req.error = reason;
    await saveRestoreRequestRecord(workspace, req);
    return req;
  }

  public async getStorageStats(rootPath: string): Promise<WorkspaceStorageStats> {
    const workspace = await this.getWorkspace(rootPath);
    if (!workspace) {
      return { blobCount: 0, totalBlobBytes: 0, checkpointCount: 0 };
    }
    return this.getStorageStatsForWorkspace(workspace);
  }

  public async getStorageStatsById(workspaceId: string): Promise<WorkspaceStorageStats> {
    const workspace = await this.getAuthorizedWorkspaceById(workspaceId);
    return this.getStorageStatsForWorkspace(workspace);
  }

  private async getStorageStatsForWorkspace(
    workspace: Workspace,
  ): Promise<WorkspaceStorageStats> {
    const blobStore = new ContentAddressedStore(workspace.storagePath);
    const blobStats = await blobStore.getStats();
    const index = await this.readOrRebuildIndex(workspace, false);
    return {
      blobCount: blobStats.blobCount,
      totalBlobBytes: blobStats.totalBytes,
      checkpointCount: index.checkpointIds.length,
    };
  }
}

function collectFilesystemEntries(checkpoint: Checkpoint): Record<string, FileEntry> {
  const fsResource = checkpoint.resources.find((r) => r.resourceType === 'filesystem');
  return fsResource?.manifest?.entries ?? {};
}

function manifestsEqual(
  a: Record<string, FileEntry>,
  b: Record<string, FileEntry>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key]?.sha256 !== b[key]?.sha256) return false;
  }
  return true;
}
