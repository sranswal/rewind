import { createDefaultAdapterRegistry } from '@rewind/adapters';
import { RewindEngine, type CheckpointCoverage, type CheckpointKind } from '@rewind/core';

function normalizeKind(kind?: string): CheckpointKind {
  if (!kind || kind === 'minor') return 'minor';
  if (kind === 'major') return 'major';
  throw new Error(`Invalid checkpoint kind: ${kind}. Expected 'minor' or 'major'.`);
}

function parseCsv(csv?: string): string[] | undefined {
  if (!csv || !csv.trim()) {
    return undefined;
  }
  const items = csv
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function assertDatabaseMcpEnabled(): void {
  if (process.env.REWIND_ALLOW_DB_MCP !== '1') {
    throw new Error(
      'Database MCP operations are disabled until Gateway localhost firewall restrictions are verified and REWIND_ALLOW_DB_MCP=1 is set.',
    );
  }
}

/**
 * Native GraftCode Receiver surface for Rewind.
 *
 * Security boundary:
 * - Operates strictly on opaque `workspaceId` and `resourceId` values for previously
 *   initialized, user-authorized workspaces.
 * - Does not expose `initializeWorkspace`, `applyRestore`, arbitrary filesystem paths,
 *   database connection strings, raw SQL queries, or secrets.
 * - Sensitive database MCP operations (`createDeepCheckpoint`, database `requestRestore`)
 *   require `REWIND_ALLOW_DB_MCP=1` after Gateway network restrictions are in place.
 */
export class RewindGatewayService {
  private static createEngine(): RewindEngine {
    return new RewindEngine({
      adapters: createDefaultAdapterRegistry().list(),
    });
  }

  public static async getWorkspaceStatus(workspaceId: string): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const workspace = await engine.getAuthorizedWorkspaceById(workspaceId);
    const stats = await engine.getStorageStatsById(workspaceId);
    const resources = await engine.listResourcesById(workspaceId);
    return JSON.stringify({
      initialized: true,
      workspaceId: workspace.id,
      name: workspace.name,
      gitDetected: workspace.gitDetected,
      initializedAt: workspace.initializedAt,
      registeredResourceCount: resources.length,
      stats,
    });
  }

  public static async createCheckpoint(
    workspaceId: string,
    label: string,
    kind = 'minor',
    description = '',
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const checkpoint = await engine.createCheckpointById(workspaceId, {
      label,
      kind: normalizeKind(kind),
      coverage: 'light',
      trigger: 'agent',
      description: description.trim() || undefined,
    });
    return JSON.stringify(checkpoint);
  }

  public static async createDeepCheckpoint(
    workspaceId: string,
    label: string,
    kind = 'minor',
    description = '',
  ): Promise<string> {
    assertDatabaseMcpEnabled();
    const engine = RewindGatewayService.createEngine();
    const checkpoint = await engine.createCheckpointById(workspaceId, {
      label,
      kind: normalizeKind(kind),
      coverage: 'deep' as CheckpointCoverage,
      trigger: 'agent',
      description: description.trim() || undefined,
    });
    return JSON.stringify(checkpoint);
  }

  public static async listCheckpoints(
    workspaceId: string,
    limit = 25,
    kind = '',
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const normalizedKind = kind.trim() ? normalizeKind(kind.trim()) : undefined;
    const checkpoints = await engine.listCheckpointsById(workspaceId, {
      limit: limit > 0 ? limit : undefined,
      kind: normalizedKind,
    });
    return JSON.stringify(checkpoints);
  }

  public static async getCheckpoint(workspaceId: string, checkpointId: string): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const checkpoint = await engine.getCheckpointById(workspaceId, checkpointId);
    return JSON.stringify(checkpoint);
  }

  public static async compareCheckpoints(
    workspaceId: string,
    fromCheckpointId: string,
    toCheckpointId: string,
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const diff = await engine.compareCheckpointsById(
      workspaceId,
      fromCheckpointId,
      toCheckpointId,
    );
    return JSON.stringify(diff);
  }

  public static async listResources(workspaceId: string): Promise<string> {
    assertDatabaseMcpEnabled();
    const engine = RewindGatewayService.createEngine();
    const resources = await engine.listResourcesById(workspaceId);
    return JSON.stringify(
      resources.map((r) => ({
        id: r.id,
        resourceType: r.resourceType,
        provider: r.provider,
        displayName: r.displayName,
        databaseName: r.databaseName,
        recoveryPolicy: r.recoveryPolicy,
        hasCredentials: Boolean(r.credentialRef),
        enabled: r.enabled,
        registeredAt: r.registeredAt,
      })),
    );
  }

  public static async getResourceStatus(workspaceId: string, resourceId: string): Promise<string> {
    assertDatabaseMcpEnabled();
    const engine = RewindGatewayService.createEngine();
    const resource = await engine.getResourceById(workspaceId, resourceId);
    if (!resource) {
      throw new Error(`Resource not found: ${resourceId}`);
    }
    const checkpoints = await engine.listCheckpointsById(workspaceId, { limit: 15 });
    let lastSnapshot: Record<string, unknown> | null = null;
    for (const cp of checkpoints) {
      const snap = cp.resources.find((r) => r.resourceId === resource.id);
      if (snap) {
        lastSnapshot = {
          checkpointId: cp.id,
          status: snap.status,
          capturedAt: snap.capturedAt,
          error: snap.error,
          tableCount: snap.databaseSnapshot?.tableCount,
          integrityCheck: snap.databaseSnapshot?.integrityCheck,
          captureKind: snap.cloudSnapshot?.captureKind,
          recoverable: snap.cloudSnapshot?.recoverable,
          retentionExpiresAt: snap.cloudSnapshot?.retentionExpiresAt,
        };
        break;
      }
    }
    return JSON.stringify({
      id: resource.id,
      resourceType: resource.resourceType,
      provider: resource.provider,
      displayName: resource.displayName,
      recoveryPolicy: resource.recoveryPolicy,
      hasCredentials: Boolean(resource.credentialRef),
      enabled: resource.enabled,
      lastSnapshot,
    });
  }

  public static async previewRestore(
    workspaceId: string,
    checkpointId: string,
    selectedPathsCsv = '',
    selectedResourceIdsCsv = '',
    includeFilesystem = true,
  ): Promise<string> {
    const selectedResourceIds = parseCsv(selectedResourceIdsCsv);
    if (selectedResourceIds || !includeFilesystem) {
      assertDatabaseMcpEnabled();
    }
    const engine = RewindGatewayService.createEngine();
    const plan = await engine.previewRestoreById(workspaceId, checkpointId, {
      selectedPaths: parseCsv(selectedPathsCsv),
      selectedResourceIds,
      includeFilesystem,
    });
    return JSON.stringify(plan);
  }

  public static async requestRestore(
    workspaceId: string,
    checkpointId: string,
    reason: string,
    selectedPathsCsv = '',
    selectedResourceIdsCsv = '',
    includeFilesystem = true,
  ): Promise<string> {
    const selectedResourceIds = parseCsv(selectedResourceIdsCsv);
    if (selectedResourceIds || !includeFilesystem) {
      assertDatabaseMcpEnabled();
    }
    const engine = RewindGatewayService.createEngine();
    const request = await engine.createRestoreRequestById(workspaceId, checkpointId, reason, {
      selectedPaths: parseCsv(selectedPathsCsv),
      selectedResourceIds,
      includeFilesystem,
    });
    return JSON.stringify(request);
  }

  public static async getRestoreRequestStatus(
    workspaceId: string,
    requestId: string,
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const request = await engine.getRestoreRequestById(workspaceId, requestId);
    return JSON.stringify(request);
  }

  public static async requestDeepCheckpoint(
    workspaceId: string,
    label: string,
    reason: string,
    kind = 'minor',
    selectedResourceIdsCsv = '',
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const req = await engine.createCheckpointRequestById(workspaceId, {
      label,
      kind: normalizeKind(kind),
      reason,
      selectedResourceIds: parseCsv(selectedResourceIdsCsv),
    });
    return JSON.stringify(req);
  }

  public static async getCheckpointRequestStatus(
    workspaceId: string,
    requestId: string,
  ): Promise<string> {
    const engine = RewindGatewayService.createEngine();
    const req = await engine.getCheckpointRequestById(workspaceId, requestId);
    return JSON.stringify(req);
  }
}
