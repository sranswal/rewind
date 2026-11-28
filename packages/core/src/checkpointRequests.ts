import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readJsonFile, withFileLock, writeJsonAtomic } from '@rewind/storage';
import type { CheckpointKind, Workspace } from './models.js';

const DEFAULT_REQUEST_TTL_MS = 15 * 60 * 1000;
const CP_REQUEST_ID_PATTERN = /^cpreq-[a-f0-9]{12}$/;

export type CheckpointRequestStatus =
  | 'pending'
  | 'claimed'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'failed';

export interface DeepCheckpointRequest {
  requestId: string;
  workspaceId: string;
  label: string;
  kind: CheckpointKind;
  reason: string;
  selectedResourceIds?: string[];
  createdAt: string;
  expiresAt: string;
  status: CheckpointRequestStatus;
  claimedAt?: string;
  resolvedAt?: string;
  checkpointId?: string;
  error?: string;
}

export function validateCheckpointRequestId(requestId: string): string {
  const trimmed = requestId.trim();
  if (!CP_REQUEST_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid checkpoint request ID format: ${requestId}`);
  }
  return trimmed;
}

function requestFilePath(workspace: Workspace, requestId: string): string {
  return path.join(workspace.storagePath, 'checkpoint-requests', `${requestId}.json`);
}

function requestLockPath(workspace: Workspace): string {
  return path.join(workspace.storagePath, '.checkpoint-requests.lock');
}

export async function createCheckpointRequestRecord(
  workspace: Workspace,
  params: {
    label: string;
    kind: CheckpointKind;
    reason: string;
    selectedResourceIds?: string[];
  },
  ttlMs = DEFAULT_REQUEST_TTL_MS,
): Promise<DeepCheckpointRequest> {
  const trimmedReason = params.reason.trim();
  if (!trimmedReason) {
    throw new Error('A reason is required when requesting a Deep checkpoint.');
  }

  return withFileLock(requestLockPath(workspace), async () => {
    const existing = await listCheckpointRequestRecords(workspace, 'pending');
    const duplicate = existing.find(
      (r) =>
        r.label === params.label.trim() &&
        JSON.stringify(r.selectedResourceIds ?? []) ===
          JSON.stringify(params.selectedResourceIds ?? []),
    );
    if (duplicate) {
      return duplicate;
    }

    const now = Date.now();
    const req: DeepCheckpointRequest = {
      requestId: `cpreq-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      workspaceId: workspace.id,
      label: params.label.trim() || 'Agent Deep Checkpoint',
      kind: params.kind,
      reason: trimmedReason,
      selectedResourceIds: params.selectedResourceIds,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + Math.max(1000, ttlMs)).toISOString(),
      status: 'pending',
    };

    await writeJsonAtomic(requestFilePath(workspace, req.requestId), req);
    return req;
  });
}

export async function loadCheckpointRequestRecord(
  workspace: Workspace,
  requestId: string,
): Promise<DeepCheckpointRequest | null> {
  const validId = validateCheckpointRequestId(requestId);
  const req = await readJsonFile<DeepCheckpointRequest>(requestFilePath(workspace, validId));
  if (!req) return null;

  if (req.status === 'pending' && Date.now() > Date.parse(req.expiresAt)) {
    req.status = 'expired';
    req.resolvedAt = new Date().toISOString();
    await writeJsonAtomic(requestFilePath(workspace, validId), req);
  }
  return req;
}

export async function claimCheckpointRequestRecord(
  workspace: Workspace,
  requestId: string,
): Promise<DeepCheckpointRequest> {
  const validId = validateCheckpointRequestId(requestId);
  return withFileLock(requestLockPath(workspace), async () => {
    const req = await loadCheckpointRequestRecord(workspace, validId);
    if (!req) {
      throw new Error(`Checkpoint request not found: ${validId}`);
    }
    if (req.status !== 'pending') {
      throw new Error(`Checkpoint request ${validId} cannot be claimed (status: ${req.status}).`);
    }
    req.status = 'claimed';
    req.claimedAt = new Date().toISOString();
    await writeJsonAtomic(requestFilePath(workspace, validId), req);
    return req;
  });
}

export async function saveCheckpointRequestRecord(
  workspace: Workspace,
  req: DeepCheckpointRequest,
): Promise<void> {
  await writeJsonAtomic(requestFilePath(workspace, req.requestId), req);
}

export async function listCheckpointRequestRecords(
  workspace: Workspace,
  statusFilter?: CheckpointRequestStatus,
): Promise<DeepCheckpointRequest[]> {
  const dir = path.join(workspace.storagePath, 'checkpoint-requests');
  const files = await fs.readdir(dir).catch(() => []);
  const results: DeepCheckpointRequest[] = [];

  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp-')) continue;
    const reqId = file.slice(0, -5);
    if (!CP_REQUEST_ID_PATTERN.test(reqId)) continue;
    const req = await loadCheckpointRequestRecord(workspace, reqId).catch(() => null);
    if (!req) continue;
    if (statusFilter && req.status !== statusFilter) continue;
    results.push(req);
  }

  results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return results;
}
