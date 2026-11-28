# Rewind — AI Agent Safety Instructions (Optional Guidance)

> **Note:** These instructions are guidance for AI coding agents working with Rewind via MCP. They do not replace Rewind's built-in authorization, path validation, or human-approval safeguards.

When working in a workspace protected by **Rewind**:

1. **Inspect Workspace Status First**:
   Call `getWorkspaceStatus(workspaceId)` before making significant changes.
2. **Create a Checkpoint Before Risky Edits**:
   Call `createCheckpoint(workspaceId, label, "minor")` before multi-file refactors or experimental edits.
3. **Request a Deep Checkpoint Before Database Migrations**:
   If registered databases exist, call `requestDeepCheckpoint(workspaceId, label, reason)` before schema migrations and wait for user approval via `getCheckpointRequestStatus(workspaceId, requestId)`.
4. **Verify Checkpoint Coverage**:
   Check `status` (`"complete"` vs `"partial"`) and `coverage` (`"light"` vs `"deep"`). Never treat a `"partial"` checkpoint as a complete recovery guarantee.
5. **Preview Before Requesting Restoration**:
   Always call `previewRestore(workspaceId, checkpointId, ...)` to inspect affected files or resources before calling `requestRestore`.
6. **Respect Human Approval**:
   Restoration and Deep checkpoint requests require explicit developer approval in VS Code. Never attempt to bypass safeguards.
7. **Never Request or Expose Secrets**:
   Never read, log, or request `.env` secrets, `GC_PROJECT_KEY`, database passwords, or Neon API keys.
