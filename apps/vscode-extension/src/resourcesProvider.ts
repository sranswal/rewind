import * as vscode from 'vscode';
import type { Checkpoint, RegisteredResourceConfig, RewindEngine } from '@rewind/core';

export class ResourceTreeItem extends vscode.TreeItem {
  constructor(
    public readonly resourceId: string,
    public readonly resourceType: string,
    label: string,
    description: string,
    tooltipLines: string[],
    iconId: string,
    public readonly config?: RegisteredResourceConfig,
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = new vscode.MarkdownString(tooltipLines.join('\n'));
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.contextValue = config ? 'rewind.resource' : 'rewind.filesystemResource';
    this.command = {
      command: 'rewind.inspectResource',
      title: 'Inspect Resource',
      arguments: [this],
    };
  }
}

export class RewindResourcesProvider implements vscode.TreeDataProvider<ResourceTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    ResourceTreeItem | undefined | void
  >();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private workspaceRoot: string | undefined;

  constructor(private readonly engine: RewindEngine) {}

  public setWorkspaceRoot(rootPath: string | undefined): void {
    this.workspaceRoot = rootPath;
    this.refresh();
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: ResourceTreeItem): vscode.TreeItem {
    return element;
  }

  public async getChildren(element?: ResourceTreeItem): Promise<ResourceTreeItem[]> {
    if (element || !vscode.workspace.isTrusted || !this.workspaceRoot) {
      return [];
    }

    if (!(await this.engine.isInitialized(this.workspaceRoot))) {
      return [];
    }

    const checkpoints = await this.engine.listCheckpoints(this.workspaceRoot, { limit: 15 });
    const latestFsSnap = findLatestSnapshot(checkpoints, 'filesystem');
    const items: ResourceTreeItem[] = [
      new ResourceTreeItem(
        'filesystem',
        'filesystem',
        'Workspace Files',
        latestFsSnap
          ? `filesystem · ${latestFsSnap.manifest?.totalFiles ?? 0} files · ${formatTime(latestFsSnap.capturedAt)}`
          : 'filesystem · Ready',
        [
          '**Workspace Files**',
          '- Type: `filesystem`',
          '- Capability: Capture & Selective/Full Restore',
          `- Last Snapshot: ${latestFsSnap ? latestFsSnap.capturedAt : 'None'}`,
        ],
        'folder-library',
      ),
    ];

    const registered = await this.engine.listResources(this.workspaceRoot);
    for (const res of registered) {
      const latestSnap = findLatestSnapshot(checkpoints, res.resourceType, res.id);
      const isCloud = res.resourceType === 'postgres' || res.resourceType === 'neon';
      const credLabel = res.credentialRef ? 'Credentials stored' : 'No credentials';

      let statusText: string;
      if (latestSnap) {
        if (latestSnap.status !== 'complete') {
          statusText = `Error: ${latestSnap.error ?? latestSnap.status}`;
        } else if (latestSnap.databaseSnapshot) {
          statusText = `${latestSnap.databaseSnapshot.tableCount} tables · ${formatTime(latestSnap.capturedAt)}`;
        } else if (latestSnap.cloudSnapshot) {
          const exp = latestSnap.cloudSnapshot.retentionExpiresAt;
          const expired = exp ? Date.now() > Date.parse(exp) : false;
          statusText = expired
            ? 'Reference expired'
            : `${latestSnap.cloudSnapshot.captureKind} · ${formatTime(latestSnap.capturedAt)}`;
        } else {
          statusText = formatTime(latestSnap.capturedAt);
        }
      } else {
        statusText = 'Not yet captured (create Deep checkpoint)';
      }

      const icon =
        latestSnap?.status === 'failed'
          ? 'warning'
          : res.resourceType === 'neon'
            ? 'cloud'
            : 'database';

      const tooltipLines = [
        `**${res.displayName}**`,
        `- Resource ID: \`${res.id}\``,
        `- Type: \`${res.resourceType}\`${res.provider ? ` (${res.provider})` : ''}`,
        res.relativePath
          ? `- Path: \`${res.relativePath}\``
          : `- Database: \`${res.databaseName ?? 'unknown'}\``,
        ...(isCloud ? [`- Credentials: ${credLabel}`, `- Policy: \`${res.recoveryPolicy ?? 'isolated-target-only'}\``] : []),
        `- Last Snapshot: ${latestSnap ? `${latestSnap.status} (${latestSnap.capturedAt})` : 'None'}`,
        ...(latestSnap?.error ? [`- Error: ${latestSnap.error}`] : []),
      ];

      items.push(
        new ResourceTreeItem(
          res.id,
          res.resourceType,
          res.displayName,
          `${res.provider ?? res.resourceType} · ${statusText}`,
          tooltipLines,
          icon,
          res,
        ),
      );
    }

    return items;
  }
}

function findLatestSnapshot(
  checkpoints: Checkpoint[],
  resourceType: string,
  resourceId?: string,
) {
  for (const cp of checkpoints) {
    for (const res of cp.resources) {
      if (res.resourceType !== resourceType) continue;
      if (resourceId && res.resourceId !== resourceId) continue;
      return res;
    }
  }
  return undefined;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
