import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ContentAddressedStore } from '@rewind/storage';
import { ExclusionMatcher } from './exclusions.js';
import type {
  FileEntry,
  FileManifest,
  GitContext,
  ResourceSnapshot,
  SkippedFile,
} from './models.js';

export function isPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function toPosixPath(relativeFsPath: string): string {
  return relativeFsPath.split(path.sep).join('/');
}

export async function detectGitContext(workspaceRoot: string): Promise<GitContext | undefined> {
  const gitDir = path.join(workspaceRoot, '.git');
  try {
    const stat = await fs.stat(gitDir);
    if (!stat.isDirectory()) return undefined;

    const headRaw = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    if (headRaw.startsWith('ref:')) {
      const refPath = headRaw.slice(4).trim();
      const branch = refPath.replace(/^refs\/heads\//, '');
      const fullRefPath = path.join(gitDir, ...refPath.split('/'));
      const headCommit = await fs
        .readFile(fullRefPath, 'utf8')
        .then((s) => s.trim())
        .catch(() => undefined);
      return { branch, headCommit, detached: false };
    }
    return { headCommit: headRaw || undefined, detached: true };
  } catch {
    return undefined;
  }
}

export interface WorkspaceScanResult {
  entries: Record<string, FileEntry>;
  skippedFiles: SkippedFile[];
  excludedCount: number;
  totalBytes: number;
}

/**
 * Walks eligible workspace files and computes their SHA-256 hashes without writing blobs.
 * Used for restore planning, validation, and duplicate-checkpoint suppression.
 */
export async function scanWorkspaceFiles(
  workspaceRoot: string,
  additionalExclusions: string[] = [],
): Promise<WorkspaceScanResult> {
  const canonicalRoot = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
  const matcher = await ExclusionMatcher.fromWorkspaceRoot(canonicalRoot, additionalExclusions);

  const entries: Record<string, FileEntry> = {};
  const skippedFiles: SkippedFile[] = [];
  const visitedDirs = new Set<string>([canonicalRoot]);
  let excludedCount = 0;
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    let dirEntries;
    try {
      dirEntries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      const rel = toPosixPath(path.relative(canonicalRoot, currentDir)) || '.';
      skippedFiles.push({
        relativePath: rel,
        reason: 'unreadable',
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirEntries) {
      const fullPath = path.join(currentDir, dirent.name);
      const relFs = path.relative(canonicalRoot, fullPath);
      const relPosix = toPosixPath(relFs);

      let lstat;
      try {
        lstat = await fs.lstat(fullPath);
      } catch (error) {
        skippedFiles.push({
          relativePath: relPosix,
          reason: 'unreadable',
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (lstat.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = await fs.realpath(fullPath);
        } catch (error) {
          skippedFiles.push({
            relativePath: relPosix,
            reason: 'broken-symlink',
            detail: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        if (!isPathInsideRoot(canonicalRoot, realTarget)) {
          skippedFiles.push({
            relativePath: relPosix,
            reason: 'symlink-escape',
            detail: `Symlink target resolves outside workspace: ${realTarget}`,
          });
          continue;
        }

        const targetStat = await fs.stat(realTarget).catch(() => null);
        if (!targetStat) {
          skippedFiles.push({ relativePath: relPosix, reason: 'broken-symlink' });
          continue;
        }

        if (targetStat.isDirectory()) {
          if (matcher.shouldExclude(relPosix, true)) {
            excludedCount += 1;
            continue;
          }
          if (!visitedDirs.has(realTarget)) {
            visitedDirs.add(realTarget);
            await walk(fullPath);
          }
          continue;
        }

        if (targetStat.isFile()) {
          if (matcher.shouldExclude(relPosix, false)) {
            excludedCount += 1;
            continue;
          }
          await hashFile(fullPath, relPosix, targetStat.mtimeMs, targetStat.mode);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        if (matcher.shouldExclude(relPosix, true)) {
          excludedCount += 1;
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (lstat.isFile()) {
        if (matcher.shouldExclude(relPosix, false)) {
          excludedCount += 1;
          continue;
        }
        await hashFile(fullPath, relPosix, lstat.mtimeMs, lstat.mode);
      }
    }
  }

  async function hashFile(
    fullPath: string,
    relPosix: string,
    mtimeMs: number,
    mode: number,
  ): Promise<void> {
    try {
      const data = await fs.readFile(fullPath);
      const sha256 = createHash('sha256').update(data).digest('hex');
      entries[relPosix] = {
        relativePath: relPosix,
        sha256,
        size: data.length,
        mtimeMs,
        mode,
      };
      totalBytes += data.length;
    } catch (error) {
      skippedFiles.push({
        relativePath: relPosix,
        reason: 'error',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await walk(canonicalRoot);
  return { entries, skippedFiles, excludedCount, totalBytes };
}

export async function captureFilesystemSnapshot(
  workspaceRoot: string,
  blobStore: ContentAddressedStore,
  additionalExclusions: string[] = [],
): Promise<ResourceSnapshot> {
  const canonicalRoot = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
  const matcher = await ExclusionMatcher.fromWorkspaceRoot(canonicalRoot, additionalExclusions);

  const entries: Record<string, FileEntry> = {};
  const skippedFiles: SkippedFile[] = [];
  const visitedDirs = new Set<string>([canonicalRoot]);

  let totalBytes = 0;
  let excludedCount = 0;
  let deduplicatedCount = 0;

  async function walk(currentDir: string): Promise<void> {
    let dirEntries;
    try {
      dirEntries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      const rel = toPosixPath(path.relative(canonicalRoot, currentDir)) || '.';
      skippedFiles.push({
        relativePath: rel,
        reason: 'unreadable',
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirEntries) {
      const fullPath = path.join(currentDir, dirent.name);
      const relFs = path.relative(canonicalRoot, fullPath);
      const relPosix = toPosixPath(relFs);

      let lstat;
      try {
        lstat = await fs.lstat(fullPath);
      } catch (error) {
        skippedFiles.push({
          relativePath: relPosix,
          reason: 'unreadable',
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (lstat.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = await fs.realpath(fullPath);
        } catch (error) {
          skippedFiles.push({
            relativePath: relPosix,
            reason: 'broken-symlink',
            detail: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        if (!isPathInsideRoot(canonicalRoot, realTarget)) {
          skippedFiles.push({
            relativePath: relPosix,
            reason: 'symlink-escape',
            detail: `Symlink target resolves outside workspace: ${realTarget}`,
          });
          continue;
        }

        const targetStat = await fs.stat(realTarget).catch(() => null);
        if (!targetStat) {
          skippedFiles.push({
            relativePath: relPosix,
            reason: 'broken-symlink',
          });
          continue;
        }

        if (targetStat.isDirectory()) {
          if (matcher.shouldExclude(relPosix, true)) {
            excludedCount += 1;
            continue;
          }
          if (!visitedDirs.has(realTarget)) {
            visitedDirs.add(realTarget);
            await walk(fullPath);
          }
          continue;
        }

        if (targetStat.isFile()) {
          if (matcher.shouldExclude(relPosix, false)) {
            excludedCount += 1;
            continue;
          }
          await captureFile(fullPath, relPosix, targetStat.mtimeMs, targetStat.mode);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        if (matcher.shouldExclude(relPosix, true)) {
          excludedCount += 1;
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (lstat.isFile()) {
        if (matcher.shouldExclude(relPosix, false)) {
          excludedCount += 1;
          continue;
        }
        await captureFile(fullPath, relPosix, lstat.mtimeMs, lstat.mode);
      }
    }
  }

  async function captureFile(
    fullPath: string,
    relPosix: string,
    mtimeMs: number,
    mode: number,
  ): Promise<void> {
    try {
      const result = await blobStore.putFile(fullPath);
      if (result.deduplicated) {
        deduplicatedCount += 1;
      }
      entries[relPosix] = {
        relativePath: relPosix,
        sha256: result.sha256,
        size: result.size,
        mtimeMs,
        mode,
      };
      totalBytes += result.size;
    } catch (error) {
      skippedFiles.push({
        relativePath: relPosix,
        reason: 'error',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await walk(canonicalRoot);

  const totalFiles = Object.keys(entries).length;
  const manifest: FileManifest = {
    entries,
    totalFiles,
    totalBytes,
  };

  return {
    adapterId: 'filesystem',
    resourceType: 'filesystem',
    label: 'Workspace Files',
    capturedAt: new Date().toISOString(),
    status: skippedFiles.length > 0 ? 'partial' : 'complete',
    manifest,
    skippedFiles,
    excludedCount,
    deduplicatedCount,
  };
}
