import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';

export type SupportedAgentClient = 'antigravity' | 'cursor' | 'claude-code' | 'copilot' | 'generic';

export interface AgentConfigProposal {
  client: SupportedAgentClient;
  displayName: string;
  configPath: string | null;
  entryKey: string;
  proposedJson: string;
  cliHint?: string;
}

export function buildAgentConfigProposal(
  client: SupportedAgentClient,
  mcpUrl: string,
  workspaceRoot?: string,
): AgentConfigProposal {
  switch (client) {
    case 'cursor':
      return {
        client,
        displayName: 'Cursor',
        configPath: workspaceRoot
          ? path.join(workspaceRoot, '.cursor', 'mcp.json')
          : path.join(os.homedir(), '.cursor', 'mcp.json'),
        entryKey: 'mcpServers',
        proposedJson: JSON.stringify(
          { mcpServers: { rewind: { url: mcpUrl } } },
          null,
          2,
        ),
      };
    case 'claude-code':
      return {
        client,
        displayName: 'Claude Code',
        configPath: workspaceRoot ? path.join(workspaceRoot, '.mcp.json') : null,
        entryKey: 'mcpServers',
        proposedJson: JSON.stringify(
          { mcpServers: { rewind: { type: 'http', url: mcpUrl } } },
          null,
          2,
        ),
        cliHint: `claude mcp add --transport http rewind ${mcpUrl}`,
      };
    case 'copilot':
      return {
        client,
        displayName: 'VS Code Copilot',
        configPath: workspaceRoot ? path.join(workspaceRoot, '.vscode', 'mcp.json') : null,
        entryKey: 'servers',
        proposedJson: JSON.stringify(
          { servers: { rewind: { type: 'http', url: mcpUrl } } },
          null,
          2,
        ),
      };
    case 'antigravity':
      return {
        client,
        displayName: 'Antigravity',
        configPath: path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
        entryKey: 'mcpServers',
        proposedJson: JSON.stringify(
          { mcpServers: { rewind: { serverUrl: mcpUrl } } },
          null,
          2,
        ),
      };
    case 'generic':
    default:
      return {
        client: 'generic',
        displayName: 'Generic Streamable HTTP MCP Client',
        configPath: null,
        entryKey: 'mcpServers',
        proposedJson: JSON.stringify(
          { mcpServers: { rewind: { type: 'http', url: mcpUrl } } },
          null,
          2,
        ),
      };
  }
}

export async function mergeMcpConfigFile(
  filePath: string,
  rootKey: string,
  serverEntry: Record<string, unknown>,
): Promise<{ backupPath?: string; mergedContent: string }> {
  let existingObj: Record<string, unknown> = {};
  let backupPath: string | undefined;

  const exists = await fs
    .stat(filePath)
    .then((s) => s.isFile())
    .catch(() => false);

  if (exists) {
    const raw = await fs.readFile(filePath, 'utf8');
    existingObj = JSON.parse(raw) as Record<string, unknown>;
    backupPath = `${filePath}.bak-${Date.now()}`;
    await fs.writeFile(backupPath, raw, 'utf8');
  }

  const container =
    (existingObj[rootKey] as Record<string, unknown> | undefined) ?? {};
  const merged = {
    ...existingObj,
    [rootKey]: {
      ...container,
      rewind: serverEntry,
    },
  };

  const mergedContent = JSON.stringify(merged, null, 2) + '\n';
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tempPath, mergedContent, 'utf8');
  await fs.rename(tempPath, filePath);

  return { backupPath, mergedContent };
}

export async function runConnectAiAgentFlow(
  mcpUrl: string,
  workspaceRoot: string | undefined,
  workspaceId: string | undefined,
): Promise<void> {
  const pick = await vscode.window.showQuickPick(
    [
      { label: 'Antigravity', description: '~/.gemini/antigravity/mcp_config.json', client: 'antigravity' as const },
      { label: 'Cursor', description: '.cursor/mcp.json (Streamable HTTP)', client: 'cursor' as const },
      { label: 'Claude Code', description: '.mcp.json or claude mcp add --transport http', client: 'claude-code' as const },
      { label: 'VS Code Copilot', description: '.vscode/mcp.json (type: http)', client: 'copilot' as const },
      { label: 'Generic MCP Client', description: 'Copy Streamable HTTP endpoint & JSON', client: 'generic' as const },
    ],
    { placeHolder: 'Select an AI coding agent to connect to Rewind' },
  );
  if (!pick) return;

  const proposal = buildAgentConfigProposal(pick.client, mcpUrl, workspaceRoot);
  const wsHint = workspaceId ? `\n\nAuthorized Workspace ID: ${workspaceId}` : '';
  const cliNote = proposal.cliHint ? `\n\nCLI Alternative:\n${proposal.cliHint}` : '';

  if (!proposal.configPath) {
    await vscode.env.clipboard.writeText(proposal.proposedJson);
    void vscode.window.showInformationMessage(
      `Copied ${proposal.displayName} MCP configuration to clipboard.${wsHint}`,
    );
    return;
  }

  const action = await vscode.window.showInformationMessage(
    `Configure ${proposal.displayName} for Rewind MCP?`,
    {
      modal: true,
      detail:
        `Target file: ${proposal.configPath}\n` +
        `Existing servers will be preserved and a .bak backup will be created before writing.\n\n` +
        `Entry to merge:\n${proposal.proposedJson}${cliNote}${wsHint}`,
    },
    'Write Config',
    'Copy to Clipboard',
    'Open Config File',
  );

  if (action === 'Copy to Clipboard') {
    await vscode.env.clipboard.writeText(proposal.proposedJson);
    void vscode.window.showInformationMessage('Copied MCP configuration to clipboard.');
  } else if (action === 'Open Config File') {
    const uri = vscode.Uri.file(proposal.configPath);
    await vscode.commands.executeCommand('vscode.open', uri);
  } else if (action === 'Write Config') {
    const parsed = JSON.parse(proposal.proposedJson) as Record<string, Record<string, Record<string, unknown>>>;
    const serverEntry = parsed[proposal.entryKey]!.rewind!;
    const res = await mergeMcpConfigFile(proposal.configPath, proposal.entryKey, serverEntry);
    void vscode.window.showInformationMessage(
      `Updated ${proposal.configPath}${res.backupPath ? ` (backup: ${path.basename(res.backupPath)})` : ''}.`,
    );
  }
}
