import type { ContentAddressedStore } from '@rewind/storage';
import type { CredentialProvider } from './credentials.js';

export type CheckpointKind = 'major' | 'minor';

export type CheckpointCoverage = 'light' | 'deep';

export type CheckpointTrigger =
  | 'init'
  | 'manual'
  | 'auto'
  | 'git-commit'
  | 'git-merge'
  | 'git-branch'
  | 'safety'
  | 'restore'
  | 'agent';

export type CheckpointStatus = 'complete' | 'partial';

export type ResourceSnapshotStatus = 'complete' | 'partial' | 'failed';

export type ResourceType = 'filesystem' | 'sqlite' | 'postgres' | 'neon';

export type CloudProviderType = 'postgres' | 'neon' | 'supabase';

export type RecoveryPolicy = 'isolated-target-only';

export interface Workspace {
  id: string;
  name: string;
  rootPath: string;
  storagePath: string;
  initializedAt: string;
  schemaVersion: number;
  gitDetected: boolean;
}

export interface RegisteredResourceConfig {
  id: string;
  resourceType: ResourceType;
  displayName: string;
  relativePath: string;
  registeredAt: string;
  enabled: boolean;
  credentialRef?: string;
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
  metadata?: Record<string, unknown>;
}

export interface FileEntry {
  relativePath: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  mode: number;
}

export interface FileManifest {
  entries: Record<string, FileEntry>;
  totalFiles: number;
  totalBytes: number;
}

export type SkippedFileReason =
  | 'symlink-escape'
  | 'broken-symlink'
  | 'unreadable'
  | 'error';

export interface SkippedFile {
  relativePath: string;
  reason: SkippedFileReason;
  detail?: string;
}

export interface DatabaseTableInfo {
  name: string;
  columns: string[];
}

export interface DatabaseSnapshotMetadata {
  resourceId: string;
  databaseName: string;
  relativePath: string;
  sha256: string;
  size: number;
  capturedAt: string;
  journalMode: string;
  tableCount: number;
  tables: DatabaseTableInfo[];
  integrityCheck: 'ok' | 'failed';
}

export interface CloudSnapshotMetadata {
  resourceId: string;
  provider: CloudProviderType;
  databaseName: string;
  captureKind: 'logical-dump' | 'provider-pitr-reference' | 'provider-branch';
  serverVersion?: string;
  backupFormat?: string;
  sha256?: string;
  size?: number;
  capturedAt: string;
  schemas?: string[];
  verificationStatus: 'verified' | 'unverified' | 'failed';
  neonProjectId?: string;
  neonSourceBranchId?: string;
  neonSourceBranchName?: string;
  neonRecoveryTimestamp?: string;
  retentionWindowHours?: number;
  retentionExpiresAt?: string;
  recoverable: boolean;
  limitations?: string[];
}

export interface ResourceSnapshot {
  adapterId: string;
  resourceId?: string;
  resourceType: string;
  label: string;
  capturedAt: string;
  status: ResourceSnapshotStatus;
  restoreCapable?: boolean;
  error?: string;
  manifest?: FileManifest;
  databaseSnapshot?: DatabaseSnapshotMetadata;
  cloudSnapshot?: CloudSnapshotMetadata;
  skippedFiles: SkippedFile[];
  excludedCount: number;
  deduplicatedCount: number;
  metadata?: Record<string, unknown>;
}

export interface AdapterContext {
  workspace: Workspace;
  blobStore: ContentAddressedStore;
  resourceConfig?: RegisteredResourceConfig;
  credentialProvider?: CredentialProvider;
}

export interface ResourceValidationResult {
  valid: boolean;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface ResourceRestorePreview {
  resourceId: string;
  resourceType: string;
  label: string;
  action: 'restore' | 'skip';
  targetSha256?: string;
  currentSha256?: string;
  provider?: CloudProviderType;
  isolatedTarget?: boolean;
  targetDatabaseOrBranch?: string;
  modifiesOriginal?: boolean;
  requiresCredentials?: boolean;
  estimatedCostNote?: string;
  expired?: boolean;
  reason?: string;
  warnings: string[];
}

export interface ResourceRestoreOutcome {
  resourceId: string;
  resourceType: string;
  status: 'completed' | 'failed' | 'verified';
  integrityCheck?: 'ok' | 'failed';
  isolatedTargetCreated?: string;
  originalUntouched?: boolean;
  connectionSwitchRequired?: boolean;
  error?: string;
}

export interface CloudRestoreExecutionOptions {
  targetDatabaseUrl?: string;
  targetBranchName?: string;
  isolatedTarget?: boolean;
}

export interface ResourceAdapter {
  readonly id: string;
  readonly resourceType: string;
  readonly displayName: string;
  readonly restoreCapable?: boolean;
  validate?(
    workspace: Workspace,
    config: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
  ): Promise<ResourceValidationResult>;
  capture(context: AdapterContext): Promise<ResourceSnapshot>;
  describe?(snapshot: ResourceSnapshot): string;
  previewRestore?(
    workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<ResourceRestorePreview>;
  restore?(
    workspace: Workspace,
    blobStore: ContentAddressedStore,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
    options?: CloudRestoreExecutionOptions,
  ): Promise<ResourceRestoreOutcome>;
  verifyRestore?(
    workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<{ verified: boolean; detail?: string }>;
}

export interface GitContext {
  branch?: string;
  headCommit?: string;
  commitMessage?: string;
  parentCommits?: string[];
  commitTimestamp?: string;
  isMerge?: boolean;
  detached?: boolean;
  treeMatchesWorkspace?: boolean;
}

export interface CheckpointSummary {
  fileCount: number;
  totalBytes: number;
  skippedCount: number;
  excludedCount: number;
  deduplicatedCount: number;
  databaseCount?: number;
  cloudDatabaseCount?: number;
}

export interface DeepCheckpointReport {
  requestedResources: string[];
  capturedResources: string[];
  skippedResources: string[];
  failedResources: Array<{ resourceId: string; error: string }>;
  consistencyNote: string;
}

export interface Checkpoint {
  id: string;
  workspaceId: string;
  sequence: number;
  kind: CheckpointKind;
  coverage?: CheckpointCoverage;
  trigger: CheckpointTrigger;
  label: string;
  description?: string;
  createdAt: string;
  parentCheckpointId?: string;
  status: CheckpointStatus;
  resources: ResourceSnapshot[];
  summary: CheckpointSummary;
  deepReport?: DeepCheckpointReport;
  gitContext?: GitContext;
}

export interface ModifiedFileDiff {
  relativePath: string;
  before: FileEntry;
  after: FileEntry;
}

export interface CheckpointDiff {
  fromCheckpointId: string;
  toCheckpointId: string;
  added: FileEntry[];
  modified: ModifiedFileDiff[];
  deleted: FileEntry[];
  unchangedCount: number;
}

export type RestoreActionType = 'create' | 'overwrite' | 'delete' | 'skip';

export interface RestoreAction {
  relativePath: string;
  type: RestoreActionType;
  targetSha256?: string;
  currentSha256?: string;
  size?: number;
  reason?: string;
}

export interface DatabaseRestoreAction {
  resourceId: string;
  displayName: string;
  relativePath: string;
  type: 'restore' | 'skip';
  targetSha256?: string;
  currentSha256?: string;
  provider?: CloudProviderType;
  isolatedTarget?: boolean;
  targetDatabaseOrBranch?: string;
  modifiesOriginal?: boolean;
  requiresCredentials?: boolean;
  estimatedCostNote?: string;
  expired?: boolean;
  reason?: string;
}

export interface RestorePlan {
  planId: string;
  checkpointId: string;
  workspaceId: string;
  createdAt: string;
  planFingerprint: string;
  selectedPaths?: string[];
  selectedResourceIds?: string[];
  includeFilesystem?: boolean;
  expectedCurrentHashes: Record<string, string | null>;
  actions: RestoreAction[];
  databaseActions?: DatabaseRestoreAction[];
  summary: {
    createCount: number;
    overwriteCount: number;
    deleteCount: number;
    skipCount: number;
    databaseRestoreCount?: number;
  };
  warnings: string[];
}

export type ResourceJournalStatus =
  | 'pending'
  | 'in-progress'
  | 'completed'
  | 'failed'
  | 'partially-restored'
  | 'verified';

export interface RestoreResult {
  restoreId: string;
  checkpointId: string;
  safetyCheckpointId?: string;
  postRestoreCheckpointId?: string;
  executedAt: string;
  status: 'planned' | 'succeeded' | 'partial' | 'failed';
  verificationStatus: 'verified' | 'partial' | 'failed';
  plannedCount: number;
  appliedCount: number;
  completedPaths: string[];
  failedActions: Array<{ relativePath: string; error: string }>;
  databaseResults?: ResourceRestoreOutcome[];
  perResourceStatus?: Record<string, ResourceJournalStatus>;
}

export interface RestoreJournalEntry {
  restoreId: string;
  workspaceId: string;
  checkpointId: string;
  safetyCheckpointId?: string;
  postRestoreCheckpointId?: string;
  planFingerprint: string;
  startedAt: string;
  completedAt?: string;
  status: 'in-progress' | 'succeeded' | 'partial' | 'failed';
  verificationStatus?: 'verified' | 'partial' | 'failed';
  plannedActions: RestoreAction[];
  completedPaths: string[];
  failedActions: Array<{ relativePath: string; error: string }>;
  databaseActions?: DatabaseRestoreAction[];
  databaseResults?: ResourceRestoreOutcome[];
  perResourceStatus?: Record<string, ResourceJournalStatus>;
}

export type RestoreRequestStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'completed'
  | 'expired'
  | 'failed';

export interface RestoreRequest {
  requestId: string;
  workspaceId: string;
  checkpointId: string;
  selectedPaths?: string[];
  selectedResourceIds?: string[];
  includeFilesystem?: boolean;
  planFingerprint: string;
  reason: string;
  createdAt: string;
  expiresAt: string;
  status: RestoreRequestStatus;
  resolvedAt?: string;
  restoreId?: string;
  error?: string;
}

export interface WorkspaceIndex {
  workspaceId: string;
  checkpointIds: string[];
  lastSequence: number;
  updatedAt: string;
}
