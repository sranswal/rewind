import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GitContext } from './models.js';

const execFileAsync = promisify(execFile);

export interface ObservedGitState {
  isGitRepo: boolean;
  context?: GitContext;
}

async function runGitReadOnly(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 5000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Inspects Git repository state in strict read-only mode.
 * Never modifies `.git`, installs hooks, or alters Git history.
 */
export async function inspectGitState(workspaceRoot: string): Promise<ObservedGitState> {
  const insideWorkTree = await runGitReadOnly(workspaceRoot, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (insideWorkTree !== 'true') {
    return { isGitRepo: false };
  }

  const headCommit = await runGitReadOnly(workspaceRoot, ['rev-parse', 'HEAD']);
  const symbolicBranch = await runGitReadOnly(workspaceRoot, ['symbolic-ref', '--short', 'HEAD']);
  const detached = symbolicBranch === null && headCommit !== null;

  if (!headCommit) {
    // Unborn branch (repo initialized with `git init`, no commits yet)
    return {
      isGitRepo: true,
      context: {
        branch: symbolicBranch ?? undefined,
        detached: false,
      },
    };
  }

  const [commitMessage, commitTimestamp, parentsRaw, porcelainStatus] = await Promise.all([
    runGitReadOnly(workspaceRoot, ['log', '-1', '--pretty=%s', 'HEAD']),
    runGitReadOnly(workspaceRoot, ['log', '-1', '--pretty=%cI', 'HEAD']),
    runGitReadOnly(workspaceRoot, ['log', '-1', '--pretty=%P', 'HEAD']),
    runGitReadOnly(workspaceRoot, ['status', '--porcelain']),
  ]);

  const parentCommits = parentsRaw ? parentsRaw.split(/\s+/).filter(Boolean) : [];
  const isMerge = parentCommits.length > 1;
  const treeMatchesWorkspace = porcelainStatus !== null ? porcelainStatus.length === 0 : undefined;

  return {
    isGitRepo: true,
    context: {
      branch: symbolicBranch ?? undefined,
      headCommit,
      commitMessage: commitMessage ?? undefined,
      parentCommits,
      commitTimestamp: commitTimestamp ?? undefined,
      isMerge,
      detached,
      treeMatchesWorkspace,
    },
  };
}
