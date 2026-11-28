import { randomUUID } from 'node:crypto';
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

const NEON_API_BASE = 'https://console.neon.tech/api/v2';

export interface NeonProjectSummary {
  id: string;
  name: string;
  history_retention_seconds?: number;
}

export interface NeonBranchSummary {
  id: string;
  project_id: string;
  name: string;
  current_state?: string;
  parent_id?: string;
  primary?: boolean;
}

export interface NeonDatabaseSummary {
  id: number;
  branch_id: string;
  name: string;
  owner_name: string;
}

export type FetchLike = typeof fetch;

export class NeonApiClient {
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  private async request<T>(
    apiKey: string,
    apiPath: string,
    init: RequestInit = {},
  ): Promise<T> {
    const url = `${NEON_API_BASE}${apiPath}`;
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });

    const text = await res.text();
    if (!res.ok) {
      const detail = text ? text.slice(0, 300) : res.statusText;
      throw new Error(redactSecrets(`Neon API error (${res.status}): ${detail}`, [apiKey]));
    }
    return JSON.parse(text) as T;
  }

  public async listProjects(apiKey: string): Promise<NeonProjectSummary[]> {
    const data = await this.request<{ projects: NeonProjectSummary[] }>(apiKey, '/projects');
    return data.projects ?? [];
  }

  public async getProject(apiKey: string, projectId: string): Promise<NeonProjectSummary> {
    const data = await this.request<{ project: NeonProjectSummary }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}`,
    );
    return data.project;
  }

  public async listBranches(apiKey: string, projectId: string): Promise<NeonBranchSummary[]> {
    const data = await this.request<{ branches: NeonBranchSummary[] }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}/branches`,
    );
    return data.branches ?? [];
  }

  public async getBranch(
    apiKey: string,
    projectId: string,
    branchId: string,
  ): Promise<NeonBranchSummary> {
    const data = await this.request<{ branch: NeonBranchSummary }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
    );
    return data.branch;
  }

  public async listDatabases(
    apiKey: string,
    projectId: string,
    branchId: string,
  ): Promise<NeonDatabaseSummary[]> {
    const data = await this.request<{ databases: NeonDatabaseSummary[] }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
    );
    return data.databases ?? [];
  }

  public async createRecoveryBranch(
    apiKey: string,
    projectId: string,
    params: {
      name: string;
      parentId: string;
      parentTimestamp?: string;
    },
  ): Promise<{ branch: NeonBranchSummary; endpoints?: Array<{ id: string; host: string }> }> {
    const body = {
      branch: {
        name: params.name,
        parent_id: params.parentId,
        ...(params.parentTimestamp ? { parent_timestamp: params.parentTimestamp } : {}),
      },
      endpoints: [{ type: 'read_write' }],
    };

    return this.request<{ branch: NeonBranchSummary; endpoints?: Array<{ id: string; host: string }> }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}/branches`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  }

  public async getConnectionUri(
    apiKey: string,
    projectId: string,
    branchId: string,
    databaseName: string,
    roleName = 'neondb_owner',
  ): Promise<string> {
    const qs = new URLSearchParams({
      branch_id: branchId,
      database_name: databaseName,
      role_name: roleName,
    });
    const data = await this.request<{ uri: string }>(
      apiKey,
      `/projects/${encodeURIComponent(projectId)}/connection_uri?${qs.toString()}`,
    );
    return data.uri;
  }
}

export const NEON_LIMITATIONS = [
  'Neon PITR recovery references depend on the project history retention window (up to 6 hours on Free plan, 7–30 days on paid plans).',
  'Restoring creates a new isolated Neon recovery branch and read_write compute endpoint, which counts toward project branch and compute limits.',
  'The original Neon source branch is never overwritten or deleted automatically.',
];

export class NeonAdapter implements ResourceAdapter {
  public readonly id = 'neon';
  public readonly resourceType = 'neon';
  public readonly displayName = 'Neon Serverless Postgres';
  public readonly restoreCapable = true;

  private readonly client: NeonApiClient;

  constructor(fetchImpl?: FetchLike) {
    this.client = new NeonApiClient(fetchImpl);
  }

  public getApiClient(): NeonApiClient {
    return this.client;
  }

  private async resolveApiKey(
    config: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
  ): Promise<string> {
    if (!config.credentialRef || !credentialProvider) {
      throw new Error(
        `Missing credential reference or CredentialProvider for Neon resource "${config.displayName}".`,
      );
    }
    const apiKey = await credentialProvider.getSecret(config.credentialRef);
    if (!apiKey) {
      throw new Error(
        `No Neon API key stored for "${config.displayName}". Run "Rewind: Update Resource Credentials".`,
      );
    }
    return apiKey;
  }

  public async validate(
    _workspace: Workspace,
    config: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
  ): Promise<ResourceValidationResult> {
    if (!config.isDevelopmentConfirmed) {
      return {
        valid: false,
        reason: 'Explicit confirmation that this is a development Neon project/branch is required.',
      };
    }
    if (!config.neonProjectId || !config.neonBranchId || !config.databaseName) {
      return {
        valid: false,
        reason: 'Neon resource requires projectId, branchId, and databaseName.',
      };
    }

    let apiKey: string | undefined;
    try {
      apiKey = await this.resolveApiKey(config, credentialProvider);
      const [project, branch] = await Promise.all([
        this.client.getProject(apiKey, config.neonProjectId),
        this.client.getBranch(apiKey, config.neonProjectId, config.neonBranchId),
      ]);
      return {
        valid: true,
        details: {
          projectName: project.name,
          branchName: branch.name,
          historyRetentionSeconds: project.history_retention_seconds ?? 21600,
        },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        valid: false,
        reason: redactSecrets(msg, [apiKey]),
      };
    }
  }

  public async capture(context: AdapterContext): Promise<ResourceSnapshot> {
    const config = context.resourceConfig;
    if (!config) {
      throw new Error('NeonAdapter requires a RegisteredResourceConfig.');
    }

    const capturedAt = new Date().toISOString();
    let apiKey: string | undefined;
    try {
      if (!config.neonProjectId || !config.neonBranchId || !config.databaseName) {
        throw new Error('Neon resource is missing projectId, branchId, or databaseName.');
      }

      apiKey = await this.resolveApiKey(config, context.credentialProvider);
      const [project, branch] = await Promise.all([
        this.client.getProject(apiKey, config.neonProjectId),
        this.client.getBranch(apiKey, config.neonProjectId, config.neonBranchId),
      ]);

      const retentionSeconds = project.history_retention_seconds ?? 21600;
      const retentionWindowHours = Math.round((retentionSeconds / 3600) * 100) / 100;
      const retentionExpiresAt = new Date(
        Date.parse(capturedAt) + retentionSeconds * 1000,
      ).toISOString();

      const cloudMeta: CloudSnapshotMetadata = {
        resourceId: config.id,
        provider: 'neon',
        databaseName: config.databaseName,
        captureKind: 'provider-pitr-reference',
        capturedAt,
        verificationStatus: 'verified',
        neonProjectId: project.id,
        neonSourceBranchId: branch.id,
        neonSourceBranchName: branch.name,
        neonRecoveryTimestamp: capturedAt,
        retentionWindowHours,
        retentionExpiresAt,
        recoverable: true,
        limitations: NEON_LIMITATIONS,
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
        deduplicatedCount: 0,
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
        error: redactSecrets(msg, [apiKey]),
        skippedFiles: [],
        excludedCount: 0,
        deduplicatedCount: 0,
      };
    }
  }

  public describe(snapshot: ResourceSnapshot): string {
    const cloud = snapshot.cloudSnapshot;
    if (!cloud) {
      return `${snapshot.label}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`;
    }
    return `${cloud.databaseName} (Neon branch ${cloud.neonSourceBranchName ?? cloud.neonSourceBranchId}, PITR @ ${cloud.neonRecoveryTimestamp})`;
  }

  public async previewRestore(
    _workspace: Workspace,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
  ): Promise<ResourceRestorePreview> {
    const cloud = snapshot.cloudSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'neon';
    const warnings = [
      'Restoring creates a new isolated Neon recovery branch; the original source branch remains untouched.',
      ...NEON_LIMITATIONS,
    ];

    if (!cloud || snapshot.status !== 'complete' || !cloud.neonProjectId || !cloud.neonSourceBranchId) {
      return {
        resourceId,
        resourceType: this.resourceType,
        label: snapshot.label,
        action: 'skip',
        provider: 'neon',
        isolatedTarget: true,
        modifiesOriginal: false,
        requiresCredentials: true,
        reason: snapshot.error ?? 'No valid Neon recovery reference available',
        warnings,
      };
    }

    const expired =
      Boolean(cloud.retentionExpiresAt) && Date.now() > Date.parse(cloud.retentionExpiresAt!);
    if (expired) {
      return {
        resourceId,
        resourceType: this.resourceType,
        label: snapshot.label,
        action: 'skip',
        provider: 'neon',
        isolatedTarget: true,
        modifiesOriginal: false,
        requiresCredentials: true,
        expired: true,
        reason: `Neon PITR retention window expired at ${cloud.retentionExpiresAt}`,
        warnings,
      };
    }

    const proposedBranch = `rewind-restore-${randomUUID().slice(0, 6)}`;
    return {
      resourceId,
      resourceType: this.resourceType,
      label: snapshot.label,
      action: 'restore',
      provider: 'neon',
      isolatedTarget: true,
      targetDatabaseOrBranch: proposedBranch,
      modifiesOriginal: false,
      requiresCredentials: true,
      estimatedCostNote:
        'Creates 1 Neon branch and 1 read_write compute endpoint (subject to project branch limits).',
      warnings,
    };
  }

  public async restore(
    _workspace: Workspace,
    _blobStore: ContentAddressedStore,
    snapshot: ResourceSnapshot,
    config?: RegisteredResourceConfig,
    credentialProvider?: CredentialProvider,
    options?: CloudRestoreExecutionOptions,
  ): Promise<ResourceRestoreOutcome> {
    const cloud = snapshot.cloudSnapshot;
    const resourceId = config?.id ?? snapshot.resourceId ?? 'neon';
    if (!cloud || snapshot.status !== 'complete' || !cloud.neonProjectId || !cloud.neonSourceBranchId) {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        originalUntouched: true,
        error: snapshot.error ?? 'Snapshot does not contain a valid Neon recovery reference.',
      };
    }

    if (cloud.retentionExpiresAt && Date.now() > Date.parse(cloud.retentionExpiresAt)) {
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        originalUntouched: true,
        error: `Neon recovery reference expired at ${cloud.retentionExpiresAt}.`,
      };
    }

    let apiKey: string | undefined;
    try {
      if (!config) {
        throw new Error('Neon resource registration is required.');
      }
      apiKey = await this.resolveApiKey(config, credentialProvider);
      const branchName = options?.targetBranchName?.trim() || `rewind-restore-${randomUUID().slice(0, 6)}`;

      const created = await this.client.createRecoveryBranch(apiKey, cloud.neonProjectId, {
        name: branchName,
        parentId: cloud.neonSourceBranchId,
        parentTimestamp: cloud.neonRecoveryTimestamp,
      });

      const databases = await this.client.listDatabases(
        apiKey,
        cloud.neonProjectId,
        created.branch.id,
      );
      const hasDb = databases.some((d) => d.name === cloud.databaseName);

      return {
        resourceId,
        resourceType: this.resourceType,
        status: hasDb ? 'verified' : 'completed',
        integrityCheck: hasDb ? 'ok' : undefined,
        isolatedTargetCreated: `${created.branch.name} (${created.branch.id})`,
        originalUntouched: true,
        connectionSwitchRequired: true,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        resourceId,
        resourceType: this.resourceType,
        status: 'failed',
        originalUntouched: true,
        error: redactSecrets(msg, [apiKey]),
      };
    }
  }
}
