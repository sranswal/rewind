import * as vscode from 'vscode';
import type { RewindEngine } from '@rewind/core';

export const REWIND_CHECKPOINT_SCHEME = 'rewind-checkpoint';

export function buildCheckpointFileUri(
  workspaceRoot: string,
  checkpointId: string,
  relativePath: string,
): vscode.Uri {
  const normalizedRel = relativePath.replace(/^\/+/, '');
  return vscode.Uri.from({
    scheme: REWIND_CHECKPOINT_SCHEME,
    path: `/${checkpointId}/${normalizedRel}`,
    query: `root=${encodeURIComponent(workspaceRoot)}`,
  });
}

export class CheckpointContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly engine: RewindEngine) {}

  public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const rootPath = params.get('root');
    if (!rootPath) {
      return '';
    }

    const parts = uri.path.replace(/^\/+/, '').split('/');
    const checkpointId = parts[0];
    const relPath = parts.slice(1).join('/');
    if (!checkpointId || !relPath) {
      return '';
    }

    const buf = await this.engine.readCheckpointFileBlob(rootPath, checkpointId, relPath);
    if (!buf) {
      return '';
    }
    return buf.toString('utf8');
  }
}
