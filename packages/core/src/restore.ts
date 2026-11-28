import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ContentAddressedStore, writeJsonAtomic } from '@rewind/storage';
import { ExclusionMatcher } from './exclusions.js';
import type {
  Checkpoint,
  RestoreAction,
  RestoreJournalEntry,
  RestorePlan,
  RestoreResult,
  Workspace,
} from './models.js';
import { isPathInsideRoot, scanWorkspaceFiles } from './snapshotter.js';

export class StaleRestorePlanError extends Error {
  constructor(changedPaths: string[]) {
    super(
      `Restore plan is stale; workspace files changed since preview: ${changedPaths.slice(0, 5).join(', ')}${changedPaths.length > 5 ? ` (+${changedPaths.length - 5} more)` : ''}`,
    );
    this.name = 'StaleRestorePlanError';
  }
}

export class UnsafeRestorePathError extends Error {
  constructor(relPath: string, reason: string) {
    super(`Unsafe restore path "${relPath}": ${reason}`);
    this.name = 'UnsafeRestorePathError';
  }
}

const DEPENDENCY_MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'requirements.txt',
  'poetry.lock',
  'Cargo.lock',
  'go.sum',
]);

export function validateRelativeRestorePath(
  relPath: string,
  matcher: ExclusionMatcher,
): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new UnsafeRestorePathError(relPath, 'empty or relative dot path');
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    throw new UnsafeRestorePathError(relPath, 'absolute paths are forbidden');
  }
  const segments = normalized.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw new UnsafeRestorePathError(relPath, 'path traversal segments are forbidden');
  }
  if (matcher.isDefaultExcluded(normalized, false)) {
    throw new UnsafeRestorePathError(relPath, 'protected or excluded path cannot be modified');
  }
  return normalized;
}

function computePlanFingerprint(
  workspaceId: string,
  checkpointId: string,
  actions: RestoreAction[],
  expectedCurrentHashes: Record<string, string | null>,
  databaseActions: Array<{ resourceId: string; type: string; targetSha256?: string }> = [],
  includeFilesystem = true,
): string {
  const canonical = JSON.stringify({
    workspaceId,
    checkpointId,
    includeFilesystem,
    actions: actions.map((a) => ({
      relativePath: a.relativePath,
      type: a.type,
      targetSha256: a.targetSha256 ?? null,
    })),
    databaseActions: databaseActions.map((d) => ({
      resourceId: d.resourceId,
      type: d.type,
      targetSha256: d.targetSha256 ?? null,
    })),
    expectedCurrentHashes,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

async function assertSafeTargetOnDisk(canonicalRoot: string, relPosix: string): Promise<string> {
  const targetPath = path.resolve(canonicalRoot, ...relPosix.split('/'));
  if (!isPathInsideRoot(canonicalRoot, targetPath)) {
    throw new UnsafeRestorePathError(relPosix, 'resolves outside workspace root');
  }

  // Walk each existing ancestor/segment to detect symlink or junction escapes.
  const segments = relPosix.split('/');
  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    const lstat = await fs.lstat(current).catch(() => null);
    if (!lstat) break;
    if (lstat.isSymbolicLink()) {
      const real = await fs.realpath(current).catch(() => null);
      if (!real || !isPathInsideRoot(canonicalRoot, real)) {
        throw new UnsafeRestorePathError(relPosix, 'symlink or junction points outside workspace');
      }
    }
  }
  return targetPath;
}

async function verifyBlobIntegrity(
  blobStore: ContentAddressedStore,
  sha256: string,
  relPath: string,
): Promise<Buffer> {
  if (!(await blobStore.hasBlob(sha256))) {
    throw new Error(`Missing content blob ${sha256} for ${relPath}`);
  }
  const data = await blobStore.getBlob(sha256);
  const actualHash = createHash('sha256').update(data).digest('hex');
  if (actualHash !== sha256) {
    throw new Error(
      `Corrupted content blob for ${relPath}: expected ${sha256}, got ${actualHash}`,
    );
  }
  return data;
}

export { computePlanFingerprint };

export async function buildRestorePlan(
  workspace: Workspace,
  targetCheckpoint: Checkpoint,
  selectedPaths?: string[],
  additionalExclusions: string[] = [],
): Promise<RestorePlan> {
  const canonicalRoot = await fs
    .realpath(workspace.rootPath)
    .catch(() => path.resolve(workspace.rootPath));
  const matcher = await ExclusionMatcher.fromWorkspaceRoot(canonicalRoot, additionalExclusions);
  const blobStore = new ContentAddressedStore(workspace.storagePath);

  const fsResource = targetCheckpoint.resources.find((r) => r.resourceType === 'filesystem');
  const targetEntries = fsResource?.manifest?.entries ?? {};

  const selectedSet = selectedPaths
    ? new Set(selectedPaths.map((p) => validateRelativeRestorePath(p, matcher)))
    : null;

  for (const relPath of Object.keys(targetEntries)) {
    if (!selectedSet || selectedSet.has(relPath)) {
      validateRelativeRestorePath(relPath, matcher);
    }
  }

  const currentScan = await scanWorkspaceFiles(canonicalRoot, additionalExclusions);
  const currentEntries = currentScan.entries;

  const actions: RestoreAction[] = [];
  const expectedCurrentHashes: Record<string, string | null> = {};
  const warnings: string[] = [];

  if (targetCheckpoint.status === 'partial') {
    warnings.push(
      `Target checkpoint "${targetCheckpoint.label}" is partial (${targetCheckpoint.summary.skippedCount} skipped item(s)).`,
    );
  }

  // 1. Check files present in target checkpoint
  for (const [relPath, targetEntry] of Object.entries(targetEntries)) {
    if (selectedSet && !selectedSet.has(relPath)) continue;

    // Never allow historical filesystem checkpoints to overwrite or restore registered
    // database files or their sidecars via generic filesystem restoration.
    if (matcher.shouldExclude(relPath, false)) {
      if (selectedSet?.has(relPath)) {
        throw new UnsafeRestorePathError(
          relPath,
          'protected or registered database resource cannot be restored via generic filesystem restore',
        );
      }
      actions.push({
        relativePath: relPath,
        type: 'skip',
        targetSha256: targetEntry.sha256,
        reason: 'excluded-or-registered-resource',
      });
      continue;
    }

    await verifyBlobIntegrity(blobStore, targetEntry.sha256, relPath);

    const currentEntry = currentEntries[relPath];
    expectedCurrentHashes[relPath] = currentEntry?.sha256 ?? null;

    if (!currentEntry) {
      actions.push({
        relativePath: relPath,
        type: 'create',
        targetSha256: targetEntry.sha256,
        size: targetEntry.size,
      });
    } else if (currentEntry.sha256 !== targetEntry.sha256) {
      actions.push({
        relativePath: relPath,
        type: 'overwrite',
        targetSha256: targetEntry.sha256,
        currentSha256: currentEntry.sha256,
        size: targetEntry.size,
      });
    } else {
      actions.push({
        relativePath: relPath,
        type: 'skip',
        targetSha256: targetEntry.sha256,
        currentSha256: currentEntry.sha256,
        reason: 'unchanged',
      });
    }
  }

  // 2. Check files present in current workspace that are absent from target checkpoint
  const skippedInTarget = new Set(
    (fsResource?.skippedFiles ?? []).map((s) => s.relativePath),
  );
  for (const [relPath, currentEntry] of Object.entries(currentEntries)) {
    if (targetEntries[relPath]) continue;
    if (selectedSet && !selectedSet.has(relPath)) continue;

    if (skippedInTarget.has(relPath)) {
      actions.push({
        relativePath: relPath,
        type: 'skip',
        currentSha256: currentEntry.sha256,
        reason: 'skipped-in-target-checkpoint',
      });
      continue;
    }

    validateRelativeRestorePath(relPath, matcher);
    expectedCurrentHashes[relPath] = currentEntry.sha256;
    actions.push({
      relativePath: relPath,
      type: 'delete',
      currentSha256: currentEntry.sha256,
      size: currentEntry.size,
    });
  }

  actions.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  let createCount = 0;
  let overwriteCount = 0;
  let deleteCount = 0;
  let skipCount = 0;
  let touchesManifest = false;

  for (const action of actions) {
    if (action.type === 'create') createCount += 1;
    else if (action.type === 'overwrite') overwriteCount += 1;
    else if (action.type === 'delete') deleteCount += 1;
    else skipCount += 1;

    if (
      action.type !== 'skip' &&
      DEPENDENCY_MANIFESTS.has(path.posix.basename(action.relativePath))
    ) {
      touchesManifest = true;
    }
  }

  if (touchesManifest) {
    warnings.push(
      'Restoring dependency manifests (e.g. package.json or lockfiles) does not automatically reinstall dependencies.',
    );
  }

  const planFingerprint = computePlanFingerprint(
    workspace.id,
    targetCheckpoint.id,
    actions,
    expectedCurrentHashes,
  );

  return {
    planId: `plan-${randomUUID().slice(0, 12)}`,
    checkpointId: targetCheckpoint.id,
    workspaceId: workspace.id,
    createdAt: new Date().toISOString(),
    planFingerprint,
    selectedPaths: selectedSet ? Array.from(selectedSet).sort() : undefined,
    expectedCurrentHashes,
    actions,
    summary: {
      createCount,
      overwriteCount,
      deleteCount,
      skipCount,
    },
    warnings,
  };
}

export async function verifyRestoreOnDisk(
  workspace: Workspace,
  plan: RestorePlan,
  completedPaths: string[],
): Promise<'verified' | 'partial' | 'failed'> {
  if (completedPaths.length === 0) {
    const hasExecutable = plan.actions.some((a) => a.type !== 'skip');
    return hasExecutable ? 'failed' : 'verified';
  }

  const canonicalRoot = await fs
    .realpath(workspace.rootPath)
    .catch(() => path.resolve(workspace.rootPath));
  const completedSet = new Set(completedPaths);
  let allMatch = true;

  for (const action of plan.actions) {
    if (action.type === 'skip' || !completedSet.has(action.relativePath)) {
      continue;
    }
    const targetPath = path.resolve(canonicalRoot, ...action.relativePath.split('/'));
    if (action.type === 'delete') {
      const exists = await fs
        .lstat(targetPath)
        .then(() => true)
        .catch(() => false);
      if (exists) allMatch = false;
    } else if (action.targetSha256) {
      try {
        const data = await fs.readFile(targetPath);
        const hash = createHash('sha256').update(data).digest('hex');
        if (hash !== action.targetSha256) allMatch = false;
      } catch {
        allMatch = false;
      }
    }
  }

  return allMatch ? 'verified' : 'partial';
}

export async function executeRestorePlan(
  workspace: Workspace,
  plan: RestorePlan,
  createSafetyCheckpoint: () => Promise<Checkpoint>,
  createPostRestoreCheckpoint: (safetyCheckpointId: string) => Promise<Checkpoint>,
  additionalExclusions: string[] = [],
): Promise<RestoreResult> {
  if (plan.workspaceId !== workspace.id) {
    throw new Error(
      `Restore plan workspace mismatch: expected ${workspace.id}, got ${plan.workspaceId}`,
    );
  }

  const canonicalRoot = await fs
    .realpath(workspace.rootPath)
    .catch(() => path.resolve(workspace.rootPath));
  const matcher = await ExclusionMatcher.fromWorkspaceRoot(canonicalRoot, additionalExclusions);
  const blobStore = new ContentAddressedStore(workspace.storagePath);

  // 1. Revalidate plan against current workspace hashes
  const currentScan = await scanWorkspaceFiles(canonicalRoot, additionalExclusions);
  const stalePaths: string[] = [];
  for (const [relPath, expectedHash] of Object.entries(plan.expectedCurrentHashes)) {
    const actualHash = currentScan.entries[relPath]?.sha256 ?? null;
    if (actualHash !== expectedHash) {
      stalePaths.push(relPath);
    }
  }
  if (stalePaths.length > 0) {
    throw new StaleRestorePlanError(stalePaths);
  }

  const executableActions = plan.actions.filter((a) => a.type !== 'skip');

  // 2. Validate every target path and verify every required blob before touching disk
  const blobBuffers = new Map<string, Buffer>();
  for (const action of executableActions) {
    validateRelativeRestorePath(action.relativePath, matcher);
    await assertSafeTargetOnDisk(canonicalRoot, action.relativePath);
    if ((action.type === 'create' || action.type === 'overwrite') && action.targetSha256) {
      if (!blobBuffers.has(action.targetSha256)) {
        const buf = await verifyBlobIntegrity(blobStore, action.targetSha256, action.relativePath);
        blobBuffers.set(action.targetSha256, buf);
      }
    }
  }

  // 3. Create pre-restore safety checkpoint and verify it covers affected existing files
  const safetyCheckpoint = await createSafetyCheckpoint();
  const safetyEntries =
    safetyCheckpoint.resources.find((r) => r.resourceType === 'filesystem')?.manifest?.entries ??
    {};
  const safetySkipped = new Set(
    safetyCheckpoint.resources.flatMap((r) => r.skippedFiles.map((s) => s.relativePath)),
  );

  for (const action of executableActions) {
    if (action.type === 'overwrite' || action.type === 'delete') {
      if (safetySkipped.has(action.relativePath) || !safetyEntries[action.relativePath]) {
        throw new Error(
          `Safety checkpoint failed to capture affected file "${action.relativePath}"; aborting restore.`,
        );
      }
    }
  }

  // 4. Initialize durable restoration journal
  const restoreId = `restore-${randomUUID().slice(0, 12)}`;
  const journalPath = path.join(workspace.storagePath, 'restores', `${restoreId}.json`);
  const journal: RestoreJournalEntry = {
    restoreId,
    workspaceId: workspace.id,
    checkpointId: plan.checkpointId,
    safetyCheckpointId: safetyCheckpoint.id,
    planFingerprint: plan.planFingerprint,
    startedAt: new Date().toISOString(),
    status: 'in-progress',
    plannedActions: executableActions,
    completedPaths: [],
    failedActions: [],
  };
  await writeJsonAtomic(journalPath, journal);

  // 5. Execute file operations safely
  for (const action of executableActions) {
    try {
      const targetPath = await assertSafeTargetOnDisk(canonicalRoot, action.relativePath);
      if (action.type === 'delete') {
        await fs.rm(targetPath, { force: true });
      } else if (action.targetSha256) {
        const data = blobBuffers.get(action.targetSha256)!;
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        const tempPath = `${targetPath}.rewind-tmp-${process.pid}-${Date.now()}`;
        try {
          await fs.writeFile(tempPath, data);
          await fs.rename(tempPath, targetPath);
        } catch (err) {
          await fs.rm(tempPath, { force: true }).catch(() => undefined);
          throw err;
        }
      }
      journal.completedPaths.push(action.relativePath);
    } catch (error) {
      journal.failedActions.push({
        relativePath: action.relativePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 6. Verify restoration on disk
  const verificationStatus = await verifyRestoreOnDisk(
    workspace,
    plan,
    journal.completedPaths,
  );

  let status: RestoreResult['status'];
  if (journal.failedActions.length === 0 && verificationStatus === 'verified') {
    status = 'succeeded';
  } else if (journal.completedPaths.length > 0) {
    status = 'partial';
  } else {
    status = 'failed';
  }

  let postRestoreCheckpointId: string | undefined;
  if (journal.completedPaths.length > 0) {
    const postCp = await createPostRestoreCheckpoint(safetyCheckpoint.id);
    postRestoreCheckpointId = postCp.id;
  }

  journal.completedAt = new Date().toISOString();
  journal.status = status === 'succeeded' ? 'succeeded' : status === 'partial' ? 'partial' : 'failed';
  journal.verificationStatus = verificationStatus;
  journal.postRestoreCheckpointId = postRestoreCheckpointId;
  await writeJsonAtomic(journalPath, journal);

  return {
    restoreId,
    checkpointId: plan.checkpointId,
    safetyCheckpointId: safetyCheckpoint.id,
    postRestoreCheckpointId,
    executedAt: journal.completedAt,
    status,
    verificationStatus,
    plannedCount: executableActions.length,
    appliedCount: journal.completedPaths.length,
    completedPaths: journal.completedPaths,
    failedActions: journal.failedActions,
  };
}
