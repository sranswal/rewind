# Rewind - Security Model & Gateway Hardening

## Threat Model & Boundaries

1. **Network Isolation vs. Local Caller Authentication**:
   - GraftCode Gateway `gg.exe` v1.5.1 binds `0.0.0.0:18080` and `[::]:18080` (no `--host` flag is exposed).
   - Opaque `workspaceId`s and `REWIND_ALLOW_DB_MCP=1` are **not** secrets or per-client authentication mechanisms.
   - Localhost firewall rules prevent LAN/external callers from reaching the Gateway, while any local process on the same machine can invoke permitted MCP tools for already-authorized workspaces. GraftCode Gateway should only be run in a trusted local development environment.

2. **Windows Firewall Restriction & Rollback**:
   To block inbound external access to Gateway ports `18080` and `18081` (run in an elevated Administrator PowerShell):

   ```powershell
   New-NetFirewallRule -DisplayName "Rewind GraftCode Gateway Localhost Only" `
     -Direction Inbound -Action Block -Protocol TCP -LocalPort 18080,18081 `
     -RemoteAddress Any -InterfaceType Any
   ```

   **Verify rule:**
   ```powershell
   netsh advfirewall firewall show rule name="Rewind GraftCode Gateway Localhost Only"
   ```

   **Rollback:**
   ```powershell
   Remove-NetFirewallRule -DisplayName "Rewind GraftCode Gateway Localhost Only"
   ```

3. **MCP Tool Audit (Fail-Closed by Default)**:
   - **Permitted when Gateway is running**: `getWorkspaceStatus`, `createCheckpoint` (Light), `listCheckpoints`, `getCheckpoint`, `compareCheckpoints`, `previewRestore` (FS), `requestRestore` (FS), `getRestoreRequestStatus`, `requestDeepCheckpoint`, `getCheckpointRequestStatus`.
   - **Gated behind `REWIND_ALLOW_DB_MCP=1` + verified firewall**: `createDeepCheckpoint`, `listResources`, `getResourceStatus`, and DB-scoped `previewRestore`/`requestRestore`.
   - **Never exposed via MCP**: `initializeWorkspace`, `applyRestore`, raw file contents, arbitrary filesystem paths, connection strings, SQL execution, or provider branch deletion.

4. **Credential Isolation**:
   - Cloud credentials (`PostgreSQL` URLs, `Neon` API keys) and `GC_PROJECT_KEY` are never stored in `resources.json`, checkpoints, journals, or MCP responses.
   - Extension-managed credentials live in `vscode.SecretStorage`; Gateway cannot access `SecretStorage`. Agents request Deep checkpoints via `requestDeepCheckpoint`, and the trusted VS Code extension executes them after user approval.
