import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the canonical filesystem path for a workspace root,
 * falling back to path.resolve if realpath fails.
 */
export async function resolveCanonicalWorkspacePath(rootPath: string): Promise<string> {
  const resolved = path.resolve(rootPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathForHash(canonicalPath: string): string {
  const normalized = path.normalize(canonicalPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sanitizeSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'workspace';
}

/**
 * Computes a deterministic, collision-resistant workspace identifier
 * from the canonical workspace path.
 */
export function computeWorkspaceId(canonicalRootPath: string): string {
  const normalized = normalizePathForHash(canonicalRootPath);
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const baseName = sanitizeSlug(path.basename(canonicalRootPath));
  return `${baseName}-${digest}`;
}

/**
 * Resolves the default external storage root directory outside any repository.
 */
export function getDefaultStorageRoot(customStorageRoot?: string): string {
  if (customStorageRoot) {
    return path.resolve(customStorageRoot);
  }
  const envHome = process.env.REWIND_HOME;
  if (envHome && envHome.trim().length > 0) {
    return path.resolve(envHome.trim());
  }
  return path.join(os.homedir(), '.rewind');
}

export function getWorkspaceStoragePath(workspaceId: string, customStorageRoot?: string): string {
  return path.join(getDefaultStorageRoot(customStorageRoot), 'workspaces', workspaceId);
}
