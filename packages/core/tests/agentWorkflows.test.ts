import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEnvKeySwitch,
  previewEnvKeySwitch,
  RewindEngine,
} from '../src/index.js';

describe('Agent Deep Checkpoint Requests & Safe Connection Switching', () => {
  let tempRoot: string;
  let storageRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-agent-test-'));
    storageRoot = path.join(tempRoot, 'store');
    workspaceDir = path.join(tempRoot, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'app.ts'), 'export const a = 1;\n', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('claims, executes, and prevents replay/duplicates on Deep checkpoint requests', async () => {
    const engine = new RewindEngine({ storageRoot });
    const { workspace } = await engine.initializeWorkspace(workspaceDir);

    const req1 = await engine.createCheckpointRequestById(workspace.id, {
      label: 'Pre-migration Deep',
      reason: 'Need DB + file snapshot before migration',
    });
    expect(req1.status).toBe('pending');

    // Duplicate pending request with same label + resources returns existing pending request
    const dup = await engine.createCheckpointRequestById(workspace.id, {
      label: 'Pre-migration Deep',
      reason: 'Duplicate call',
    });
    expect(dup.requestId).toBe(req1.requestId);

    const approved = await engine.approveCheckpointRequest(workspaceDir, req1.requestId);
    expect(approved.request.status).toBe('completed');
    expect(approved.checkpoint.coverage).toBe('deep');
    expect(approved.checkpoint.trigger).toBe('agent');

    // Replay must fail
    await expect(
      engine.approveCheckpointRequest(workspaceDir, req1.requestId),
    ).rejects.toThrow(/cannot be claimed/);

    // Expiration must be enforced
    const expReq = await engine.createCheckpointRequestById(
      workspace.id,
      { label: 'Short TTL', reason: 'test' },
      1,
    );
    await new Promise((r) => setTimeout(r, 1100));
    const loaded = await engine.getCheckpointRequestById(workspace.id, expReq.requestId);
    expect(loaded?.status).toBe('expired');
  });

  it('safely switches env key while preserving unrelated vars and rejecting concurrent edits', async () => {
    const envPath = path.join(workspaceDir, '.env.local');
    await fs.writeFile(envPath, 'PORT=3000\nDATABASE_URL=postgres://old\nOTHER=keep\n', 'utf8');

    const preview = await previewEnvKeySwitch(workspaceDir, '.env.local', 'DATABASE_URL');
    expect(preview.keyExists).toBe(true);

    const res = await applyEnvKeySwitch(workspaceDir, preview, 'postgres://new-isolated', {
      approved: true,
    });
    expect(res.previousValue).toBe('postgres://old');

    const updated = await fs.readFile(envPath, 'utf8');
    expect(updated).toBe('PORT=3000\nDATABASE_URL=postgres://new-isolated\nOTHER=keep\n');

    // Stale preview after concurrent modification must fail
    await expect(
      applyEnvKeySwitch(workspaceDir, preview, 'postgres://another', { approved: true }),
    ).rejects.toThrow(/modified concurrently/);

    // Unsafe path outside allowed env files must be rejected
    await expect(
      previewEnvKeySwitch(workspaceDir, '../outside.env', 'DATABASE_URL'),
    ).rejects.toThrow(/Unsafe or unsupported/);
  });
});
