import * as vscode from 'vscode';
import type { RewindEngine } from '@rewind/core';
import type { GatewayManager } from './gatewayManager.js';

export class AgentConnectionTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    iconId: string,
    command?: vscode.Command,
    tooltip?: string,
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.command = command;
    if (tooltip) {
      this.tooltip = new vscode.MarkdownString(tooltip);
    }
  }
}

export class RewindAgentConnectionProvider
  implements vscode.TreeDataProvider<AgentConnectionTreeItem>
{
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    AgentConnectionTreeItem | undefined | void
  >();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private workspaceRoot: string | undefined;

  constructor(
    private readonly engine: RewindEngine,
    private readonly gatewayManager: GatewayManager,
  ) {}

  public setWorkspaceRoot(rootPath: string | undefined): void {
    this.workspaceRoot = rootPath;
    this.refresh();
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: AgentConnectionTreeItem): vscode.TreeItem {
    return element;
  }

  public async getChildren(
    element?: AgentConnectionTreeItem,
  ): Promise<AgentConnectionTreeItem[]> {
    if (element) return [];

    const status = await this.gatewayManager.getStatus();
    const workspace =
      this.workspaceRoot && vscode.workspace.isTrusted
        ? await this.engine.getWorkspace(this.workspaceRoot)
        : null;

    const stateLabel =
      status.state === 'running'
        ? 'Running'
        : status.state === 'starting'
          ? 'Starting...'
          : status.state === 'port-conflict'
            ? 'Port Conflict'
            : status.state === 'unhealthy'
              ? 'Unhealthy'
              : 'Stopped';

    const stateIcon =
      status.state === 'running'
        ? 'pass-filled'
        : status.state === 'starting'
          ? 'sync~spin'
          : status.state === 'port-conflict' || status.state === 'unhealthy'
            ? 'warning'
            : 'circle-slash';

    const setupLabel = !status.installed
      ? 'Incomplete · gg.exe not found'
      : !status.hasProjectKey
        ? 'Incomplete · GC_PROJECT_KEY missing'
        : !status.receiverFound
          ? 'Incomplete · Receiver missing'
          : status.firewallRulePresent
            ? 'Configured & Secured'
            : 'Configured · Firewall unverified';

    const setupIcon =
      status.installed && status.hasProjectKey && status.receiverFound
        ? status.firewallRulePresent
          ? 'pass-filled'
          : 'shield'
        : 'warning';

    const items: AgentConnectionTreeItem[] = [
      new AgentConnectionTreeItem(
        'Gateway Status',
        stateLabel,
        stateIcon,
        { command: 'rewind.showGatewayStatus', title: 'Show Gateway Status' },
        status.lastError,
      ),
      new AgentConnectionTreeItem(
        'Gateway Setup',
        setupLabel,
        setupIcon,
        !status.hasProjectKey
          ? { command: 'rewind.configureGatewayKey', title: 'Configure GraftCode Project Key' }
          : { command: 'rewind.showGatewayStatus', title: 'Show Gateway Status' },
        'Extension filesystem & SQLite checkpoints work without GraftCode setup.',
      ),
      new AgentConnectionTreeItem(
        'Project Key',
        status.hasProjectKey
          ? `Configured (${status.projectKeySource})`
          : 'Missing (Click to configure)',
        'key',
        { command: 'rewind.configureGatewayKey', title: 'Configure GraftCode Project Key' },
      ),
      new AgentConnectionTreeItem(
        'Gateway Version',
        status.installed ? (status.version ?? 'Installed') : 'Not Installed',
        'versions',
      ),
      new AgentConnectionTreeItem(
        'MCP Endpoint',
        status.mcpUrl,
        'plug',
        { command: 'rewind.copyMcpConfig', title: 'Copy MCP Configuration' },
      ),
      new AgentConnectionTreeItem(
        'Security Status',
        status.firewallRulePresent
          ? status.dbMcpEnabled
            ? 'Firewall Active · DB MCP Enabled'
            : 'Firewall Active · DB MCP Locked'
          : 'Localhost Firewall Not Verified · DB MCP Locked',
        status.firewallRulePresent ? 'shield' : 'lock',
      ),
      new AgentConnectionTreeItem(
        'Available Tools',
        status.state === 'running'
          ? `${status.discoveredTools.length} native MCP tools`
          : 'Start Gateway to discover tools',
        'tools',
      ),
      new AgentConnectionTreeItem(
        'Workspace Authorization',
        workspace ? `Authorized (${workspace.id})` : 'Not Initialized',
        workspace ? 'verified' : 'circle-outline',
      ),
    ];

    if (status.state === 'stopped' || status.state === 'unhealthy') {
      items.push(
        new AgentConnectionTreeItem('Start Gateway', 'Launch GraftCode Gateway', 'play', {
          command: 'rewind.startGateway',
          title: 'Start GraftCode Gateway',
        }),
      );
    } else if (status.state === 'running' && status.ownedByRewind) {
      items.push(
        new AgentConnectionTreeItem('Stop Gateway', 'Stop GraftCode Gateway', 'debug-stop', {
          command: 'rewind.stopGateway',
          title: 'Stop GraftCode Gateway',
        }),
      );
    }

    items.push(
      new AgentConnectionTreeItem(
        'Connect an AI Agent',
        'Configure Antigravity, Cursor, Claude Code, Copilot',
        'sparkle',
        { command: 'rewind.connectAiAgent', title: 'Connect an AI Agent' },
      ),
      new AgentConnectionTreeItem(
        'Copy MCP Configuration',
        'Copy Streamable HTTP JSON',
        'copy',
        { command: 'rewind.copyMcpConfig', title: 'Copy MCP Configuration' },
      ),
      new AgentConnectionTreeItem(
        'Open GraftCode Vision',
        status.visionUrl,
        'globe',
        { command: 'rewind.openGraftcodeVision', title: 'Open GraftCode Vision' },
      ),
      new AgentConnectionTreeItem(
        'Copy Agent Safety Instructions',
        'Guide agents to checkpoint before edits',
        'book',
        { command: 'rewind.copyAgentInstructions', title: 'Copy Agent Safety Instructions' },
      ),
    );

    return items;
  }
}
