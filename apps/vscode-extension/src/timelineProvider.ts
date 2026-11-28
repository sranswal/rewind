import * as vscode from 'vscode';
import type { Checkpoint, RewindEngine } from '@rewind/core';

export class CheckpointTreeItem extends vscode.TreeItem {
  constructor(public readonly checkpoint: Checkpoint) {
    super(checkpoint.label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'rewind.checkpoint';

    const timeLabel = new Date(checkpoint.createdAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    const badge = formatTriggerBadge(checkpoint);
    const coverage = checkpoint.coverage === 'deep' ? 'Deep' : 'Light';
    const dbCount = checkpoint.summary.databaseCount ?? 0;
    const dbSuffix = dbCount > 0 ? ` · ${dbCount} DB` : '';
    const warningSuffix = checkpoint.status === 'partial' ? ' · Partial' : '';

    this.description = `${badge} · ${coverage} · ${checkpoint.summary.fileCount} files${dbSuffix} · ${timeLabel}${warningSuffix}`;

    const lines = [
      `**${checkpoint.label}**`,
      `- ID: \`${checkpoint.id}\``,
      `- Kind: \`${checkpoint.kind}\` (${checkpoint.trigger})`,
      `- Coverage: \`${coverage}\` (${dbCount > 0 ? `Workspace Files + ${dbCount} Database(s)` : 'Workspace Files'})`,
      `- Status: \`${checkpoint.status}\``,
      `- Files: ${checkpoint.summary.fileCount} (${formatBytes(checkpoint.summary.totalBytes)})`,
      `- Deduplicated: ${checkpoint.summary.deduplicatedCount}`,
      `- Skipped: ${checkpoint.summary.skippedCount}`,
      `- Created: ${checkpoint.createdAt}`,
    ];

    for (const res of checkpoint.resources) {
      if (res.databaseSnapshot) {
        lines.push(
          `- DB \`${res.databaseSnapshot.databaseName}\`: ${res.status} (${res.databaseSnapshot.tableCount} tables, integrity=${res.databaseSnapshot.integrityCheck})`,
        );
      } else if (res.resourceType !== 'filesystem') {
        lines.push(`- Resource \`${res.label}\`: ${res.status}${res.error ? ` (${res.error})` : ''}`);
      }
    }

    if (checkpoint.gitContext?.headCommit) {
      lines.push(
        `- Git: \`${checkpoint.gitContext.branch ?? 'detached'}\` @ \`${checkpoint.gitContext.headCommit.slice(0, 7)}\``,
      );
      if (checkpoint.gitContext.commitMessage) {
        lines.push(`- Commit: ${checkpoint.gitContext.commitMessage}`);
      }
      if (checkpoint.gitContext.treeMatchesWorkspace === false) {
        lines.push(`- Note: Workspace had uncommitted changes at capture time`);
      }
    }

    this.tooltip = new vscode.MarkdownString(lines.join('\n'));
    this.iconPath = resolveCheckpointIcon(checkpoint);

    this.command = {
      command: 'rewind.inspectCheckpoint',
      title: 'Inspect Checkpoint',
      arguments: [checkpoint],
    };
  }
}

export class InfoTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    description?: string,
    command?: vscode.Command,
    iconId = 'info',
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.command = command;
    this.iconPath = new vscode.ThemeIcon(iconId);
  }
}

export type RewindTreeNode = CheckpointTreeItem | InfoTreeItem;

export class RewindTimelineProvider implements vscode.TreeDataProvider<RewindTreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    RewindTreeNode | undefined | void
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

  public getTreeItem(element: RewindTreeNode): vscode.TreeItem {
    return element;
  }

  public async getChildren(element?: RewindTreeNode): Promise<RewindTreeNode[]> {
    if (element) {
      return [];
    }

    if (!vscode.workspace.isTrusted) {
      return [];
    }

    if (!this.workspaceRoot) {
      return [new InfoTreeItem('No workspace folder open', undefined, undefined, 'folder')];
    }

    const initialized = await this.engine.isInitialized(this.workspaceRoot);
    if (!initialized) {
      return [];
    }

    const checkpoints = await this.engine.listCheckpoints(this.workspaceRoot);
    if (checkpoints.length === 0) {
      return [
        new InfoTreeItem(
          'No checkpoints yet',
          'Click + to create your first checkpoint',
          {
            command: 'rewind.createCheckpoint',
            title: 'Create Checkpoint',
          },
          'add',
        ),
      ];
    }

    return checkpoints.map((cp) => new CheckpointTreeItem(cp));
  }
}

function formatTriggerBadge(cp: Checkpoint): string {
  switch (cp.trigger) {
    case 'git-commit':
      return 'Git Commit';
    case 'git-merge':
      return 'Git Merge';
    case 'git-branch':
      return 'Git Branch';
    case 'init':
      return 'Initial';
    case 'auto':
      return 'Auto';
    case 'agent':
      return 'Agent';
    case 'safety':
      return 'Safety';
    case 'restore':
      return 'Restored';
    case 'manual':
    default:
      return cp.kind === 'major' ? 'Major' : 'Manual';
  }
}

function resolveCheckpointIcon(cp: Checkpoint): vscode.ThemeIcon {
  if (cp.status === 'partial') {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
  }
  switch (cp.trigger) {
    case 'git-commit':
      return new vscode.ThemeIcon('git-commit');
    case 'git-merge':
      return new vscode.ThemeIcon('git-merge');
    case 'init':
      return new vscode.ThemeIcon('bookmark');
    case 'safety':
      return new vscode.ThemeIcon('shield');
    case 'restore':
      return new vscode.ThemeIcon('discard');
    case 'auto':
      return new vscode.ThemeIcon('clock');
    case 'agent':
      return new vscode.ThemeIcon('sparkle');
    case 'manual':
    default:
      return cp.kind === 'major'
        ? new vscode.ThemeIcon('bookmark')
        : new vscode.ThemeIcon('history');
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
