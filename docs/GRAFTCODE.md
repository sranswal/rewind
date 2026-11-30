# Rewind — GraftCode Gateway & MCP Integration

This document covers the native **GraftCode Gateway** integration for **Rewind**. Rewind uses GraftCode directly (`RewindGatewayService` static methods)—it does not implement a custom MCP server or protocol wrapper.

## Verified Environment & Prerequisites

- **GraftCode Gateway (`gg.exe`)**: `v1.5.1+` (`gg_windows_amd64.zip` from [grft-dev/graftcode-gateway releases](https://github.com/grft-dev/graftcode-gateway/releases))
- **Node.js**: `>= 20.0.0` (Gateway embedded runtime: Node.js 22.18; host tested on Node.js 24.x)
- **OS**: Windows (native `gg.exe`, no Docker or WSL2 required)

## Installation & Configuration

1. Download `gg_windows_amd64.zip` from [grft-dev/graftcode-gateway releases](https://github.com/grft-dev/graftcode-gateway/releases) (v1.5.1+).
2. Extract `gg.exe` to `%LOCALAPPDATA%\graftcode\bin\gg.exe` (or add its folder to `PATH`, or set `rewind.gateway.binaryPath` in VS Code settings).
3. Configure `GC_PROJECT_KEY`:
   - **Installed VS Code Extension (Recommended)**: Run **Rewind: Configure GraftCode Project Key** in VS Code. The key is stored in `vscode.SecretStorage` and passed to the spawned `gg.exe` process via environment variables without writing to disk or logs.
   - **Local Development Fallback**: `GatewayManager` and `scripts/start-gateway.ps1` also check `process.env.GC_PROJECT_KEY` and a local `.env` file (ignored by Git). Never commit or log `GC_PROJECT_KEY`.

## Runtime & Bundled Receiver

```mermaid
flowchart LR
    Secrets["vscode.SecretStorage<br/>(GC_PROJECT_KEY)"] -->|Env var at spawn| GW["GatewayManager"]
    FW["Windows Firewall Rule<br/>(18080,18081 Block Inbound)"] -->|Verified by netsh| GW
    GW -->|Spawns in ~/.rewind/gateway| GG["gg.exe v1.5.1+"]
    GG -->|Loads ESM + .d.ts| Rec["Bundled graftcode-receiver<br/>(13 static methods)"]
```

- **Source package**: `packages/graftcode` (`name: "rewind-graftcode"`, `"main": "./dist/index.js"`, `"types": "./dist/index.d.ts"`).
- **Packaged VSIX receiver**: `apps/vscode-extension/esbuild.mjs` bundles `packages/graftcode/src/index.ts` into `graftcode-receiver/` inside the VSIX (`package.json`, `dist/index.js`, `dist/index.d.ts`) with zero external workspace dependencies.
- **Gateway working directory**: The extension launches `gg.exe` with `cwd` set to `~/.rewind/gateway` (or `$REWIND_HOME/gateway`) so Gateway cache files (`.graftcode/`) are never written into the read-only extension installation folder.

## Exposed Native MCP Tools (13)

`RewindGatewayService` in [packages/graftcode/src/index.ts](../packages/graftcode/src/index.ts) exposes 13 static methods discovered natively by GraftCode Gateway:

1. `getWorkspaceStatus(workspaceId)`
2. `createCheckpoint(workspaceId, label, kind?, description?)`
3. `createDeepCheckpoint(workspaceId, label, kind?, description?)` *(gated by `REWIND_ALLOW_DB_MCP=1`)*
4. `listCheckpoints(workspaceId, limit?, kind?)`
5. `getCheckpoint(workspaceId, checkpointId)`
6. `compareCheckpoints(workspaceId, fromCheckpointId, toCheckpointId)`
7. `listResources(workspaceId)` *(gated by `REWIND_ALLOW_DB_MCP=1`)*
8. `getResourceStatus(workspaceId, resourceId)` *(gated by `REWIND_ALLOW_DB_MCP=1`)*
9. `previewRestore(workspaceId, checkpointId, selectedPathsCsv?, selectedResourceIdsCsv?, includeFilesystem?)` *(DB scope gated by `REWIND_ALLOW_DB_MCP=1`)*
10. `requestRestore(workspaceId, checkpointId, reason, selectedPathsCsv?, selectedResourceIdsCsv?, includeFilesystem?)` *(DB scope gated by `REWIND_ALLOW_DB_MCP=1`)*
11. `getRestoreRequestStatus(workspaceId, requestId)`
12. `requestDeepCheckpoint(workspaceId, label, reason, kind?, selectedResourceIdsCsv?)`
13. `getCheckpointRequestStatus(workspaceId, requestId)`

> `initializeWorkspace` and `applyRestore` are intentionally **not** exposed through GraftCode Gateway. External AI agents can preview and request restorations, but only the trusted local VS Code extension can approve and execute them.

## Windows Firewall Restriction (Required Before Enabling DB MCP)

Because `gg.exe` v1.5.1 binds `0.0.0.0:18080` and `[::]:18080` (no `--host` flag is exposed), sensitive database MCP operations remain **disabled by default** until the developer restricts inbound access to localhost only (run in an elevated Administrator PowerShell):

```powershell
New-NetFirewallRule -DisplayName "Rewind GraftCode Gateway Localhost Only" `
  -Direction Inbound -Action Block -Protocol TCP -LocalPort 18080,18081 `
  -RemoteAddress Any -InterfaceType Any
```

`GatewayManager` inspects `netsh advfirewall firewall show rule name="Rewind GraftCode Gateway Localhost Only" verbose` to verify the rule is enabled, inbound, blocking, covers both ports, and applies to `RemoteIP: Any` before setting `REWIND_ALLOW_DB_MCP=1` (when `rewind.gateway.enableDbMcp` is also enabled).

## Startup & Endpoints

- **From VS Code**: Click **Start Gateway** in the **AI Agent Connection** view (or run **Rewind: Start GraftCode Gateway**).
- **From source repo (dev)**:
  ```powershell
  pnpm gateway
  ```
- **Or invoke `gg.exe` directly**:
  ```powershell
  $env:GC_PROJECT_KEY = "<your-project-key>"
  & "$env:LOCALAPPDATA\graftcode\bin\gg.exe" `
    --runtime nodejs `
    --modules "<repo-root>\packages\graftcode\package.json" `
    --port 18080 `
    --httpPort 18081 `
    --gatewayName rewind-local `
    --verbosity info
  ```

When running with `--port 18080`, GraftCode Gateway exposes:
- **MCP Streamable HTTP Endpoint**: `http://127.0.0.1:18080/mcp` (requires `Mcp-Session-Id` header returned by `initialize`)
- **GraftCode Vision**: `http://localhost:18080`

## Shared Storage, Concurrency & Security Boundaries

- **Shared Storage**: Both the VS Code extension and `RewindGatewayService` resolve `~/.rewind/workspaces/<workspaceId>` (or `REWIND_HOME`) using the same canonical path hash.
- **Workspace Authorization**: Initialized workspaces are recorded in `~/.rewind/authorized-workspaces.json`. All `RewindGatewayService` methods validate `workspaceId` and `checkpointId` formats to prevent path traversal and reject unknown workspaces.
- **Known Limitation (Network Binding)**: `gg.exe` v1.5.1 binds wildcard interfaces (`0.0.0.0` and `[::]`). Local processes on the same machine can still reach localhost MCP endpoints while the Gateway is running. See [SECURITY.md](SECURITY.md).
