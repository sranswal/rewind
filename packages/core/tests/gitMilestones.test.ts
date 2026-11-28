import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RewindEngine } from '../src/engine.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('Git Milestone Detection', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-git-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('handles non-Git workspaces gracefully', async () => {
    await fs.writeFile(path.join(workspaceDir, 'app.ts'), 'console.log(1);\n', 'utf8');
    const engine = new RewindEngine({ storageRoot });
    await engine.initializeWorkspace(workspaceDir);

    const milestone = await engine.syncGitMilestone(workspaceDir);
    expect(milestone).toBeNull();
  });

  it('detects new commits and merges, and avoids duplicate checkpoints on unchanged HEAD or branch switch', async () => {
    await git(workspaceDir, ['init', '-b', 'main']);
    await git(workspaceDir, ['config', 'user.email', 'test@example.com']);
    await git(workspaceDir, ['config', 'user.name', 'Test User']);

    await fs.writeFile(path.join(workspaceDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    await git(workspaceDir, ['add', '.']);
    await git(workspaceDir, ['commit', '-m', 'Initial commit']);

    const engine = new RewindEngine({ storageRoot });
    await engine.initializeWorkspace(workspaceDir);

    // Unchanged HEAD -> no duplicate major checkpoint
    expect(await engine.syncGitMilestone(workspaceDir)).toBeNull();

    // Branch switch pointing to same HEAD -> no duplicate major checkpoint
    await git(workspaceDir, ['checkout', '-b', 'feature/a']);
    expect(await engine.syncGitMilestone(workspaceDir)).toBeNull();

    // New commit on feature/a -> major git-commit checkpoint
    await fs.writeFile(path.join(workspaceDir, 'feature.ts'), 'export const f = true;\n', 'utf8');
    await git(workspaceDir, ['add', '.']);
    await git(workspaceDir, ['commit', '-m', 'Add feature A']);

    const commitCp = await engine.syncGitMilestone(workspaceDir);
    expect(commitCp).not.toBeNull();
    expect(commitCp!.kind).toBe('major');
    expect(commitCp!.trigger).toBe('git-commit');
    expect(commitCp!.label).toBe('Commit: Add feature A');
    expect(commitCp!.gitContext?.branch).toBe('feature/a');
    expect(commitCp!.gitContext?.isMerge).toBe(false);

    // Merge into main -> major git-merge checkpoint
    await git(workspaceDir, ['checkout', 'main']);
    await fs.writeFile(path.join(workspaceDir, 'main-only.ts'), 'export const m = 1;\n', 'utf8');
    await git(workspaceDir, ['add', '.']);
    await git(workspaceDir, ['commit', '-m', 'Main update']);
    await engine.syncGitMilestone(workspaceDir);

    await git(workspaceDir, ['merge', '--no-ff', 'feature/a', '-m', 'Merge feature/a']);
    const mergeCp = await engine.syncGitMilestone(workspaceDir);
    expect(mergeCp).not.toBeNull();
    expect(mergeCp!.kind).toBe('major');
    expect(mergeCp!.trigger).toBe('git-merge');
    expect(mergeCp!.gitContext?.isMerge).toBe(true);
    expect(mergeCp!.gitContext?.parentCommits?.length).toBe(2);
  }, 20000);
});
