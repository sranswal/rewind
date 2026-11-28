# Rewind

**Git remembers your code. Rewind remembers your workspace.**  
*Build fearlessly. Rewind safely.*

Rewind is a local-first checkpoint and recovery tool for developers and AI coding agents. It complements Git by capturing automatic filesystem checkpoints, coordinating SQLite database backups, and providing safe, human-approved restoration without modifying your Git history.

---

## Why Rewind?

Modern development—especially with AI coding agents—modifies more than committed source files. Developers routinely lose work in:
- Intermediate edits and experiments between Git commits
- Eligible untracked files and local configuration
- Local SQLite databases altered during schema migrations or agent refactors

Git is built for versioned source history, not continuous local workspace recovery. Rewind fills that gap with a native VS Code workflow and a content-addressed local store.

## Key Features

- **One-Click VS Code Initialization**: Native onboarding modal and `Workspace Timeline` view for trusted workspaces.
- **Automatic & Milestone Checkpoints**: Debounced automatic minor checkpoints on file saves, Git commit/merge major milestones, and named manual checkpoints.
- **Light & Deep Coverage**: Light checkpoints capture workspace files (respecting `.gitignore` and secret exclusions); Deep checkpoints capture workspace files plus registered database backups.
- **Content-Addressed Storage**: SHA-256 deduplicated blob store and atomic JSON manifests under `~/.rewind/workspaces/<workspaceId>` (or `REWIND_HOME`), with exclusive file locking and automatic index recovery.
- **Native Diff Preview & Selective Restoration**: Compare any checkpoint against your current workspace in VS Code's diff editor and restore all or selected files.
- **Pre-Restore Safety Checkpoints & Undo**: Every restoration creates a safety checkpoint first so you can undo any restore.
- **Coordinated SQLite Recovery**: Register local `.db` / `.sqlite` / `.sqlite3` files for WAL-mode online backups (`node:sqlite`) and coordinated code + database recovery.
- **GraftCode Native MCP & Human Approval**: Bundles a self-contained **GraftCode** receiver (`RewindGatewayService`) inside the VS Code extension, manages `gg.exe` lifecycle, and lets AI agents create checkpoints or submit restore requests that only you can approve in VS Code.
- **Native Sidebar Views & Agent Onboarding**: `Workspace Timeline`, `Protected Resources`, and `AI Agent Connection` views with one-click setup for Antigravity, Cursor, Claude Code, and VS Code Copilot.

---

## Installation

### Prerequisites

- **VS Code** `>= 1.90.0`
- **Node.js** `>= 20.0.0` (Node `22.5+` / `24.x` recommended for built-in `node:sqlite`)
- **pnpm** `>= 9.0.0` (for building from source)
- **GraftCode Gateway (`gg.exe` v1.5.1+)** *(optional, required only for AI agent MCP integration)*: Download from [grft-dev/graftcode-gateway releases](https://github.com/grft-dev/graftcode-gateway/releases) to `%LOCALAPPDATA%\graftcode\bin\gg.exe` (or add to `PATH`).

> Basic filesystem and SQLite checkpoints work without installing GraftCode Gateway.

### Install from Local VSIX

Build or obtain `rewind-vscode-0.2.0.vsix` (see [Local Development and Testing](#local-development-and-testing)), then install it in VS Code:

```powershell
code --install-extension releases/rewind-vscode-0.2.0.vsix
```

---

## Quick Start

1. Open a project folder in VS Code and **trust the workspace**.
2. Click the **Rewind** icon in the Activity Bar and select **Initialize Rewind** (or run **Rewind: Initialize Workspace** from the Command Palette).
3. Edit and save files—Rewind automatically creates debounced minor checkpoints in **Workspace Timeline**.
4. *(Optional)* Run **Rewind: Register SQLite Database** and select a local `.db` file, then run **Rewind: Create Deep Checkpoint**.
5. Right-click any checkpoint to **Compare with Current Workspace**, **Restore Checkpoint**, or **Restore Selected Files**.
6. Try the reproducible SQLite recovery example in [examples/rewind-demo/README.md](examples/rewind-demo/README.md).

---

## Understanding Checkpoints

| Dimension | Options | Description |
| :--- | :--- | :--- |
| **Kind** | `minor` / `major` | Minor checkpoints track automatic or incremental edits; major checkpoints mark initialization, Git commits/merges, or named milestones. |
| **Coverage** | `light` / `deep` | **Light** captures workspace files only. **Deep** captures workspace files plus registered database snapshots/references. |
| **Status** | `complete` / `partial` | Rewind never marks a checkpoint `complete` if any eligible file failed to read or a symlink escaped the workspace. |

---

## Supported Resource Types

| Resource | Status | Capture Mechanism | Recovery Scope |
| :--- | :--- | :--- | :--- |
| **Workspace Filesystem** | Verified | SHA-256 content-addressed blobs | Full or selective file restore + safety undo |
| **SQLite (WAL mode)** | Implemented & verified | `node:sqlite` online `backup()` + `PRAGMA integrity_check` | Coordinated code + database restore |
| **PostgreSQL** | Adapter implemented; live verification pending | `pg_dump --format=custom` CLI | Isolated target development database only |
| **Neon** | Experimental; live verification pending | Neon API v2 PITR timestamp reference | Isolated recovery branch creation |
| **Supabase** | Generic PostgreSQL compatibility only | Direct PostgreSQL connection via `PostgresAdapter` | Does not back up Auth, Storage, Edge Functions, or Realtime |

Rewind is a local developer recovery tool, not enterprise production disaster recovery software.

---

## GraftCode MCP and AI Agent Integration

Rewind uses **GraftCode** natively (`packages/graftcode/src/index.ts` exports `RewindGatewayService` as plain static methods)—no custom MCP server or protocol wrapper is used.

1. Run **Rewind: Configure GraftCode Project Key** in VS Code to store `GC_PROJECT_KEY` in `vscode.SecretStorage`.
2. In **AI Agent Connection**, click **Start Gateway** to launch `gg.exe` against the extension's bundled `graftcode-receiver`.
3. Run **Rewind: Connect an AI Agent** to configure **Antigravity**, **Cursor**, **Claude Code**, or **VS Code Copilot** over Streamable HTTP (`http://127.0.0.1:18080/mcp`).

Agents can inspect workspace status, create Light checkpoints, preview restores, and submit restore or Deep-checkpoint requests (`13` native MCP tools). `initializeWorkspace` and `applyRestore` are never exposed via MCP—restorations always require explicit developer approval in VS Code. See [docs/GRAFTCODE.md](docs/GRAFTCODE.md) and [docs/AGENT_SETUP.md](docs/AGENT_SETUP.md).

---

## Recovery and Safety

- **Restore Preview**: Computes a `planFingerprint` (SHA-256) bound to current disk hashes; stale plans are rejected before any file is modified.
- **Safety Checkpoints & Undo**: Before overwriting or deleting files or restoring SQLite databases, Rewind creates a pre-restore safety checkpoint.
- **SQLite Sidecar Isolation**: Registered SQLite databases and their `-wal`, `-shm`, and `-journal` sidecars are excluded from Light filesystem manifests so historical code restores never corrupt live databases.
- **Credential Isolation**: `GC_PROJECT_KEY`, PostgreSQL URLs, and Neon API keys are stored in `vscode.SecretStorage` and are never written to `resources.json`, checkpoint manifests, or MCP responses.

See [docs/RESTORATION.md](docs/RESTORATION.md) and [docs/SECURITY.md](docs/SECURITY.md) for full details.

---

## Architecture Overview

```mermaid
flowchart LR
  Agent["AI Coding Agent<br/>(Antigravity / Cursor / Claude / Copilot)"] -->|Streamable HTTP /mcp| GG["GraftCode Gateway (gg.exe v1.5.1+)"]
  GG -->|Native Static Methods| Receiver["rewind-graftcode Receiver<br/>(Bundled in VSIX)"]
  Receiver -->|Read / Write| Store["~/.rewind Content-Addressed Store<br/>& Request Queue"]
  VSCode["Rewind VS Code Extension"] -->|Approve & Execute| Store
  VSCode -->|SecretStorage| Secrets["GC_PROJECT_KEY & DB Credentials"]
  VSCode -->|Manage Lifecycle| GG
```

- `packages/storage` (`@rewind/storage`): Content-addressed blob store, atomic JSON persistence, and advisory file locking.
- `packages/core` (`@rewind/core`): VS Code-independent `RewindEngine`, scheduler, Git milestone sync, restore planner, and request queues.
- `packages/adapters` (`@rewind/adapters`): `FilesystemAdapter`, `SqliteAdapter`, `PostgresAdapter`, and `NeonAdapter`.
- `packages/graftcode` (`rewind-graftcode`): Native `RewindGatewayService` static-method receiver.
- `apps/vscode-extension` (`rewind-vscode`): VS Code UI, `GatewayManager`, `SecretStorage` integration, and bundled `graftcode-receiver`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for details.

---

## Local Development and Testing

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

Package the VS Code extension locally:

```powershell
Push-Location apps/vscode-extension
pnpm exec vsce package --no-dependencies --out ../../releases/rewind-vscode-0.2.0.vsix
Pop-Location
```

---

## Documentation

- [Product Overview](docs/PRODUCT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Multi-Resource & SQLite Recovery](docs/RESOURCES.md)
- [Safe Restoration](docs/RESTORATION.md)
- [Security Model & Firewall Guide](docs/SECURITY.md)
- [GraftCode Gateway & MCP Guide](docs/GRAFTCODE.md)
- [AI Agent Setup Guide](docs/AGENT_SETUP.md)
- [AI Agent Safety Instructions](docs/AGENT_INSTRUCTIONS.md)
- [PostgreSQL & Supabase Compatibility](docs/POSTGRESQL.md)
- [Neon Serverless Postgres](docs/NEON.md)
- [SQLite Inventory Demo](examples/rewind-demo/README.md)

---

## Known Limitations

- **No cross-resource atomicity**: Filesystem and SQLite restores execute sequentially with pre-restore safety backups; if an active writer holds a SQLite write lock, database restoration aborts cleanly.
- **Gateway network binding**: `gg.exe` v1.5.1 binds `0.0.0.0` / `[::]` without a `--host` flag. Database MCP tools remain disabled (`REWIND_ALLOW_DB_MCP=1` withheld) until a Windows Firewall inbound block rule for ports `18080,18081` is verified, and any local process on the same machine can still reach localhost MCP endpoints while the Gateway is running.
- **Cloud & live verification**: PostgreSQL CLI backup/restore and Neon PITR branch recovery are implemented and unit-tested with mocks, but live provider verification is pending.
- **Dependency environments**: Restoring `package.json` or lockfiles restores the files only; it does not run `pnpm install` / `npm install`.

---

## Contributing and License

Contributions are welcome via issues and pull requests. Please run `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test` before submitting changes.

Rewind is licensed under the [MIT License](LICENSE).

---

*Acknowledgments: Rewind was originally developed for Build Verse under PS11: AI Agents & MCP, powered by [GraftCode](https://github.com/grft-dev/graftcode-gateway).*
