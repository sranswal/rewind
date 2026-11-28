# Rewind — Architecture

## Monorepo Layout

Rewind is structured as a `pnpm` workspace with strict TypeScript (`ES2022` / `NodeNext`):

- `packages/storage` (`@rewind/storage`): Local persistence layer providing `ContentAddressedStore` (SHA-256 sharded blob storage under `objects/<aa>/<sha256>`), atomic JSON helpers (`writeJsonAtomic`, `readJsonFile`), and cross-process advisory file locking (`acquireFileLock`, `withFileLock`).
- `packages/core` (`@rewind/core`): Independent checkpoint engine with **zero dependency on the VS Code API**. Defines domain models (`Workspace`, `Checkpoint`, `ResourceSnapshot`, `ResourceAdapter`, `FileManifest`, `RestorePlan`, `RestoreResult`), deterministic workspace identity, exclusion & `.gitignore` matching, symlink-escape protection, workspace authorization registry (`authorized-workspaces.json`), `CheckpointScheduler`, Git milestone sync, restore planner/executor, and agent request queues.
- `packages/adapters` (`@rewind/adapters`): Pluggable `ResourceAdapter` implementations (`FilesystemAdapter`, `SqliteAdapter`, `PostgresAdapter`, `NeonAdapter`) and `AdapterRegistry`.
- `packages/graftcode` (`rewind-graftcode`): Native GraftCode Receiver surface (`RewindGatewayService`) exposing static methods directly over `RewindEngine` without custom REST wrappers or a hand-rolled MCP server.
- `apps/vscode-extension` (`rewind-vscode`): Native VS Code consumer bundled with `esbuild`, providing workspace trust checks, modal initialization, `Workspace Timeline`, `Protected Resources`, `AI Agent Connection`, `GatewayManager`, `SecretStorage` credential management, native diff preview, and the bundled `graftcode-receiver` artifact.

## Component & Trust Boundary Diagram

```mermaid
flowchart LR
  Agent["AI Coding Agent"] -->|Streamable HTTP /mcp| GG["GraftCode Gateway (gg.exe)"]
  GG -->|Native Static Methods| Receiver["Bundled graftcode-receiver<br/>(RewindGatewayService)"]
  Receiver -->|Authorized workspaceId| Store["~/.rewind Store &<br/>Request Queues"]
  VSCode["Rewind VS Code Extension"] -->|User-Approved Execute| Store
  VSCode -->|SecretStorage| Secrets["GC_PROJECT_KEY & DB Credentials"]
  VSCode -->|Spawn & Health Probe| GG
```

## Key Architectural Decisions

1. **Core Engine Isolation**: Keeping `@rewind/core` free of `vscode` imports allows the same engine to power the VS Code extension, the GraftCode Gateway receiver, and automated Vitest tests.
2. **Shared External Content-Addressed Storage**: Both the VS Code extension and GraftCode Gateway use `~/.rewind/workspaces/<workspaceId>` (or `REWIND_HOME`), preventing repository pollution and deduplicating unchanged files across checkpoints by SHA-256 digest.
3. **Cross-Process Concurrency Safety**: Workspace initialization and checkpoint creation acquire `.workspace.lock` (`wx` exclusive file creation with bounded 10s wait and 30s stale recovery). Immutable `checkpoints/<id>.json` manifests are written atomically before `index.json` is updated, and `RewindEngine` rebuilds `index.json` from `checkpoints/*.json` if interrupted.
4. **Restoration Approval Boundary**: External MCP callers via `RewindGatewayService` cannot initialize workspaces (`initializeWorkspace`) or execute restorations (`applyRestore`). Agents can preview plans (`previewRestore`) and queue requests (`requestRestore`, `requestDeepCheckpoint`), which the trusted VS Code extension presents to the developer for explicit approval.
5. **Self-Contained VSIX Receiver**: `apps/vscode-extension/esbuild.mjs` bundles `packages/graftcode/src/index.ts` into `graftcode-receiver/dist/index.js` alongside `index.d.ts` and `package.json`, allowing `gg.exe` to run cleanly from an installed VSIX outside the development monorepo. See [GRAFTCODE.md](GRAFTCODE.md) for details.
