import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic } from '@rewind/storage';
import type { RestorePlan, RestoreRequest, Workspace } from './models.js';

const DEFAULT_REQUEST_TTL_MS = 15 * 60 * 1000; // 15 minutes
const REQUEST_ID_PATTERN = /^req-[a-f0-9]{12}$/;

export function validateRestoreRequestId(requestId: string): string {
  const trimmed = requestId.trim();
  if (!REQUEST_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid restore request ID format: ${requestId}`);
  }
  return trimmed;
}

function requestFilePath(workspace: Workspace, requestId: string): string {
  return path.join(workspace.storagePath, 'restore-requests', `${requestId}.json`);
}

export async function createRestoreRequestRecord(
  workspace: Workspace,
  plan: RestorePlan,
  reason: string,
  ttlMs = DEFAULT_REQUEST_TTL_MS,
): Promise<RestoreRequest> {
  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    throw new Error('A reason is required when requesting a restoration.');
  }

  const now = Date.now();
  const request: RestoreRequest = {
    requestId: `req-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    workspaceId: workspace.id,
    checkpointId: plan.checkpointId,
    selectedPaths: plan.selectedPaths,
    planFingerprint: plan.planFingerprint,
    reason: trimmedReason,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + Math.max(1000, ttlMs)).toISOString(),
    status: 'pending',
  };

  await writeJsonAtomic(requestFilePath(workspace, request.requestId), request);
  return request;
}

export async function loadRestoreRequestRecord(
  workspace: Workspace,
  requestId: string,
): Promise<RestoreRequest | null> {
  const validId = validateRestoreRequestId(requestId);
  const req = await readJsonFile<RestoreRequest>(requestFilePath(workspace, validId));
  if (!req) return null;

  if (req.status === 'pending' && Date.now() > Date.parse(req.expiresAt)) {
    req.status = 'expired';
    req.resolvedAt = new Date().toISOString();
    await writeJsonAtomic(requestFilePath(workspace, validId), req);
  }
  return req;
}

export async function saveRestoreRequestRecord(
  workspace: Workspace,
  request: RestoreRequest,
): Promise<void> {
  await writeJsonAtomic(requestFilePath(workspace, request.requestId), request);
}

export async function listRestoreRequestRecords(
  workspace: Workspace,
  statusFilter?: RestoreRequest['status'],
): Promise<RestoreRequest[]> {
  const dir = path.join(workspace.storagePath, 'restore-requests');
  const files = await fs.readdir(dir).catch(() => []);
  const results: RestoreRequest[] = [];

  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp-')) continue;
    const reqId = file.slice(0, -5);
    if (!REQUEST_ID_PATTERN.test(reqId)) continue;
    const req = await loadRestoreRequestRecord(workspace, reqId).catch(() => null);
    if (!req) continue;
    if (statusFilter && req.status !== statusFilter) continue;
    results.push(req);
  }

  results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return results;
}
