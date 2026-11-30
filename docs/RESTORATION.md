# Rewind - Safe Restoration Architecture

Rewind's restoration engine is implemented inside `@rewind/core` ([restore.ts](../packages/core/src/restore.ts)) with zero VS Code API dependencies, ensuring consistent safety checks across the VS Code extension and automated tests.

## Restore Planning (`previewRestore`)

1. Validates workspace authorization and target checkpoint integrity.
2. Validates every target/selected relative path (rejects `..` traversal, absolute paths, Windows drive letters, `.git`, `.rewind`, and protected/secret exclusions).
3. Verifies every required content blob exists in `ContentAddressedStore` and matches its expected SHA-256 digest.
4. Compares the target checkpoint manifest against current eligible workspace file hashes (without writing new blobs) and classifies each path as `create`, `overwrite`, `delete`, or `skip`.
5. Computes a canonical `planFingerprint` (SHA-256) bound to `workspaceId`, `checkpointId`, planned actions, and `expectedCurrentHashes`.

## Pre-Restore Safety Checkpoints & Undo

```mermaid
sequenceDiagram
    participant Caller as VS Code / User
    participant Engine as RewindEngine
    participant Disk as Workspace &amp; SQLite DB
    participant Store as ~/.rewind Store

    Caller->>Engine: previewRestore(checkpointId)
    Engine-->>Caller: RestorePlan + planFingerprint
    Caller->>Engine: applyRestore(plan, { approved: true })
    Engine->>Disk: Revalidate expectedCurrentHashes
    alt Disk changed since preview
        Engine-->>Caller: Throw StaleRestorePlanError
    else Disk matches preview
        Engine->>Store: Create pre-restore safety checkpoint
        Engine->>Disk: Atomic file writes + SQLite backup()
        Engine->>Disk: verifyRestore() (SHA-256 + integrity_check)
        Engine->>Store: Write restore journal &amp; post-restore checkpoint
    end
```

Before modifying any workspace file or registered database, `applyRestore` (which requires `{ approved: true }`):
- Revalidates `expectedCurrentHashes` against current disk state; if any affected file changed since preview, throws `StaleRestorePlanError`.
- Validates every target path and parent directory on disk against symlink or junction escapes.
- Creates a **pre-restore safety checkpoint** (`trigger: 'safety'`) and verifies it captured every existing file that will be overwritten or deleted (and registered databases when restoring databases). If safety capture fails or skips affected files, restoration aborts before modifying the workspace.
- After restoration completes, creates a post-restore checkpoint (`trigger: 'restore'`) referencing the target and safety checkpoint IDs. Users can undo any restoration by restoring the pre-restore safety checkpoint.

## Deep & Resource-Specific Restoration

- **SQLite**: Stages the content-addressed backup in temporary storage, verifies `PRAGMA integrity_check`, checks for active write locks (`BEGIN IMMEDIATE; ROLLBACK;`), cleans stale `-wal`/`-shm`/`-journal` sidecars, restores via `node:sqlite` `backup()`, and re-verifies `PRAGMA integrity_check === 'ok'`.
- **PostgreSQL & Neon**: Adapters are implemented for isolated target restoration / isolated Neon branch creation without overwriting the source database; live provider verification is pending.

## Restoration Journaling & Partial Failure Behavior

Each restoration writes a durable journal to `<storagePath>/restores/<restoreId>.json`:
- Records `restoreId`, `checkpointId`, `safetyCheckpointId`, `planFingerprint`, `plannedActions`, `completedPaths`, `failedActions`, and `verificationStatus`.
- File writes use per-file atomic temp-file writes and renames. Cross-file and cross-resource atomicity is **not** claimed: if a failure occurs mid-restore, `applyRestore` reports `status: 'partial'` with exact `completedPaths` and `failedActions` and preserves the pre-restore safety checkpoint for recovery.
- `verifyRestore` verifies on disk that every completed file path matches its target SHA-256 (or is absent for `delete`).

## Agent Restoration Approval Workflow

External AI agents using GraftCode MCP **cannot** execute `applyRestore` directly:
1. An agent calls `previewRestore` to inspect planned changes.
2. An agent calls `requestRestore(workspaceId, checkpointId, reason, selectedPathsCsv?, selectedResourceIdsCsv?, includeFilesystem?)`, which persists a `RestoreRequest` (`status: 'pending'`, 15-minute TTL, bound to `planFingerprint`) under `<storagePath>/restore-requests/<requestId>.json`.
3. The trusted local VS Code extension detects pending requests and prompts the user to review, approve, or reject.
4. Upon approval, the extension revalidates the plan fingerprint, checks for unsaved editor buffers, creates a safety checkpoint, executes restoration, and updates the request status (`completed`, `failed`, `rejected`, or `expired`). Completed, rejected, or expired requests cannot be replayed.

## Current Limitations

- **No cross-resource atomicity**: Filesystem and database restores execute sequentially rather than inside a single OS/DB transaction.
- **Dependency environments**: Restoring `package.json` or lockfiles restores the manifest files only; it does not automatically run `pnpm install` / `npm install`.
- **Unsaved editor buffers**: Automatic checkpoints capture saved filesystem state only. Before restoration, the VS Code extension checks for conflicting dirty editor buffers and requires saving or canceling.
