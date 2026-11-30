<div align="center">
  <img src="icon.svg" alt="Rewind" width="96" height="96" />
  <h1>Rewind</h1>
  <p><strong>Git remembers your code. Rewind remembers your workspace.</strong><br/>
  <em>Build fearlessly. Rewind safely.</em></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-18312c?style=flat-square" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/TypeScript-Strict-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/VS%20Code-%3E%3D%201.90.0-007acc?style=flat-square&logo=visualstudiocode&logoColor=white" alt="VS Code" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D%2020.0.0-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/GraftCode%20MCP-13%20Tools-5eead4?style=flat-square&labelColor=18312c" alt="GraftCode MCP" />
    <img src="https://img.shields.io/badge/Tests-41%20Passing-2ea44f?style=flat-square" alt="Tests: 41 Passing" />
    <a href="https://youtu.be/TGmZpLvWcFA"><img src="https://img.shields.io/badge/Demo-Watch%20on%20YouTube-ff0000?style=flat-square&logo=youtube&logoColor=white" alt="Watch Demo on YouTube" /></a>
  </p>

  <p>
    <a href="#installation">Installation</a> &bull;
    <a href="#quick-start">Quick Start</a> &bull;
    <a href="#how-it-works">How It Works</a> &bull;
    <a href="#supported-resources">Supported Resources</a> &bull;
    <a href="#graftcode-mcp--ai-agents">GraftCode MCP</a> &bull;
    <a href="docs/ARCHITECTURE.md">Architecture</a> &bull;
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>

  <p>
    <a href="https://youtu.be/TGmZpLvWcFA">
      <img src="docs/assets/social-preview.png" alt="Rewind — Watch Demo on YouTube" width="720" />
    </a><br/>
    <sub>Click the banner above to <a href="https://youtu.be/TGmZpLvWcFA">watch the Rewind demo on YouTube</a>.</sub>
  </p>
</div>

---

**Rewind** is a local-first checkpoint and recovery tool for developers and AI coding agents. It complements Git by capturing automatic filesystem checkpoints, coordinating SQLite database backups, and providing safe, human-approved restoration without touching your Git history.

## Why Rewind?

| Capability | Git | Rewind |
| :--- | :--- | :--- |
| Committed source history | Yes | No (complements Git) |
| Uncommitted edits between commits | Manual stash only | Automatic debounced checkpoints |
| Eligible untracked / ignored local files | Ignored | Captured (respecting secret exclusions) |
| Coordinated SQLite WAL-mode backups | No | Yes (`Deep` checkpoints via `node:sqlite`) |
| Pre-restore safety backup & undo | Manual | Automatic before every restore |
| Human-approved AI agent restore queue | No | Yes (13 native GraftCode MCP tools) |

## Key Features

- **One-Click VS Code Initialization**: Native onboarding modal, Activity Bar views (`Workspace Timeline`, `Protected Resources`, `AI Agent Connection`), and status bar indicator.
- **Automatic & Milestone Checkpoints**: Debounced minor checkpoints on file saves, Git commit/merge major milestones, and named manual checkpoints.
- **Light & Deep Coverage**: Light checkpoints capture workspace files; Deep checkpoints capture workspace files plus registered database backups.
- **Content-Addressed Storage**: SHA-256 deduplicated blob store and atomic JSON manifests under `~/.rewind/workspaces/<workspaceId>` (or `REWIND_HOME`), with exclusive file locking and automatic index recovery.
- **Native Diff Preview & Selective Restoration**: Compare any checkpoint against your current workspace in VS Code's diff editor and restore all or selected files.
- **Pre-Restore Safety Checkpoints & Undo**: Every restoration creates a safety checkpoint first so you can undo any restore.
- **GraftCode Native MCP Integration**: Bundles a self-contained **GraftCode** receiver (`RewindGatewayService`) inside the VSIX, manages `gg.exe` lifecycle, and stores `GC_PROJECT_KEY` in `vscode.SecretStorage`.

---

## Screenshots

| Workspace Timeline &amp; Protected Resources | Automatic Checkpoints After AI Edits |
| :---: | :---: |
| <img src="docs/assets/02-initial-workspace-timeline.png" alt="Initial Workspace Timeline and Protected Resources" width="440" /> | <img src="docs/assets/04-automatic-checkpoints-and-protected-resources.png" alt="Automatic Light Checkpoints After AI Edits" width="440" /> |
| **Restore Confirmation Modal** | **Application Restored** |
| <img src="docs/assets/08-rewind-restore-confirmation.png" alt="Rewind Restore Confirmation Modal" width="440" /> | <img src="docs/assets/10-mob-gameplay-after-restore.png" alt="Application Running After Restoration" width="440" /> |

---

## How It Works

### Checkpoint & Recovery Flow

```mermaid
flowchart TD
    Save["File Saved / Manual / Git Milestone"] --> Kind{"Coverage?"}
    Kind -->|Light| FS["Capture Workspace Files<br/>(exclude .git, secrets, SQLite sidecars)"]
    Kind -->|Deep| Deep["Capture Workspace Files +<br/>SQLite Online Backup (WAL-safe)"]
    FS --> CAS["SHA-256 Content-Addressed Store<br/>~/.rewind/workspaces/&lt;id&gt;"]
    Deep --> CAS
    CAS --> Timeline["VS Code Workspace Timeline"]
    Timeline -->|Restore| Preview["Preview Diff &amp; Plan Fingerprint"]
    Preview --> Safety["Create Pre-Restore Safety Checkpoint"]
    Safety --> Apply["Atomic File Writes / SQLite Restore + Verify"]
```

### Human-in-the-Loop AI Agent Workflow

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer (VS Code)
    participant Agent as AI Coding Agent
    participant GG as GraftCode Gateway (gg.exe)
    participant Store as ~/.rewind Store

    Agent->>GG: createCheckpoint(workspaceId, "Pre-refactor")
    GG->>Store: Write Light checkpoint (trigger: "agent")
    Note over Agent: Agent modifies workspace files
    Agent->>GG: previewRestore(workspaceId, checkpointId)
    GG-->>Agent: RestorePlan + planFingerprint
    Agent->>GG: requestRestore(workspaceId, checkpointId, reason)
    GG->>Store: Queue pending RestoreRequest (15m TTL)
    Store-->>Dev: VS Code prompts for explicit approval
    Dev->>Store: Approve -> Safety Backup -> Apply & Verify
    Agent->>GG: getRestoreRequestStatus(workspaceId, requestId)
    GG-->>Agent: status: "completed"
```

---

## Installation

### Prerequisites

- **VS Code** `>= 1.90.0`
- **Node.js** `>= 20.0.0` (Node `22.5+` / `24.x` recommended for built-in `node:sqlite`)
- **pnpm** `>= 9.0.0` (for building from source)
- **GraftCode Gateway (`gg.exe` v1.5.1+)** *(optional, required only for AI agent MCP integration)*: Download from [grft-dev/graftcode-gateway releases](https://github.com/grft-dev/graftcode-gateway/releases) to `%LOCALAPPDATA%\graftcode\bin\gg.exe` (or add to `PATH`).

> Basic filesystem and SQLite checkpoints work without installing GraftCode Gateway.

### Install from Local VSIX

Build `rewind-vscode-0.2.0.vsix` (see [Local Development and Testing](#local-development-and-testing)), then install it in VS Code:

```powershell
code --install-extension releases/rewind-vscode-0.2.0.vsix
```

---

## Quick Start

1. Open a project folder in VS Code and **trust the workspace**.
2. Click the **Rewind** icon in the Activity Bar and select **Initialize Rewind** (or run **Rewind: Initialize Workspace**).
3. Edit and save files-Rewind automatically creates debounced minor checkpoints in **Workspace Timeline**.
4. *(Optional)* Run **Rewind: Register SQLite Database** and select a local `.db` file, then run **Rewind: Create Deep Checkpoint**.
5. Right-click any checkpoint to **Compare with Current Workspace**, **Restore Checkpoint**, or **Restore Selected Files**.
6. Try the reproducible SQLite recovery demo in [examples/rewind-demo/README.md](examples/rewind-demo/README.md):

```text
> node scripts/seed.mjs
> node src/app.mjs --verify
VERIFICATION PASSED

> node scripts/break.mjs
> node src/app.mjs --verify
# exits non-zero after breaking schema + code change

# After restoring the Deep checkpoint in Rewind:
> node src/app.mjs --verify
VERIFICATION PASSED
```

---

## Supported Resources

| Resource | Status | Capture Mechanism | Recovery Scope |
| :--- | :--- | :--- | :--- |
| **Workspace Filesystem** | Implemented & verified | SHA-256 content-addressed blobs | Full or selective file restore + safety undo |
| **SQLite (WAL mode)** | Implemented & verified | `node:sqlite` online `backup()` + `PRAGMA integrity_check` | Coordinated code + database restore |
| **PostgreSQL** | Adapter implemented; live verification pending | `pg_dump --format=custom` CLI | Isolated target development database only |
| **Neon** | Experimental; live verification pending | Neon API v2 PITR timestamp reference | Isolated recovery branch creation |
| **Supabase** | Generic PostgreSQL compatibility only | Direct PostgreSQL connection via `PostgresAdapter` | Does not back up Auth, Storage, Edge Functions, or Realtime |

> Rewind is a local developer recovery tool, not enterprise production disaster recovery software.

---

## GraftCode MCP & AI Agents

Rewind uses **GraftCode** natively-no custom MCP server, JSON-RPC handler, or protocol wrapper is implemented.

### What Rewind Uses from GraftCode

| GraftCode Component | How Rewind Uses It |
| :--- | :--- |
| **GraftCode Gateway (`gg.exe` v1.5.1+)** | Spawned and lifecycle-managed by `GatewayManager` (`--runtime nodejs --modules <receiver>`) |
| **Native TypeScript Method Discovery** | Introspects `RewindGatewayService` static methods and `index.d.ts` to auto-generate **13 MCP tools** |
| **Streamable HTTP MCP Endpoint (`/mcp`)** | Exposes Rewind's tools at `http://127.0.0.1:18080/mcp` for Antigravity, Cursor, Claude Code, and Copilot |
| **GraftCode Vision UI** | Served at `http://localhost:18080` and linked directly from VS Code (**Rewind: Open GraftCode Vision**) |
| **`GC_PROJECT_KEY`** | Stored in `vscode.SecretStorage` and passed to `gg.exe` at launch without writing to disk |

### Setup

1. Run **Rewind: Configure GraftCode Project Key** in VS Code to store `GC_PROJECT_KEY` in `vscode.SecretStorage`.
2. In **AI Agent Connection**, click **Start Gateway** to launch `gg.exe` against the extension's bundled `graftcode-receiver`.
3. Run **Rewind: Connect an AI Agent** to configure **Antigravity**, **Cursor**, **Claude Code**, or **VS Code Copilot** over Streamable HTTP (`http://127.0.0.1:18080/mcp`).

All **13 native MCP tools** are documented in [docs/GRAFTCODE.md](docs/GRAFTCODE.md). `initializeWorkspace` and `applyRestore` are never exposed via MCP.

---

## Architecture Overview

```mermaid
flowchart LR
  Agent["AI Coding Agent"] -->|Streamable HTTP /mcp| GG["GraftCode Gateway (gg.exe)"]
  GG -->|Native Static Methods| Receiver["Bundled graftcode-receiver<br/>(RewindGatewayService)"]
  Receiver -->|Authorized workspaceId| Store["~/.rewind Store &amp; Queues"]
  VSCode["Rewind VS Code Extension"] -->|User-Approved Execute| Store
  VSCode -->|SecretStorage| Secrets["GC_PROJECT_KEY &amp; DB Credentials"]
  VSCode -->|Lifecycle &amp; Health| GG
```

| Package | Role |
| :--- | :--- |
| `packages/storage` | Content-addressed SHA-256 blob store, atomic JSON persistence, advisory file locking |
| `packages/core` | VS Code-independent `RewindEngine`, scheduler, Git milestone sync, restore planner, request queues |
| `packages/adapters` | `FilesystemAdapter`, `SqliteAdapter`, `PostgresAdapter`, `NeonAdapter` |
| `packages/graftcode` | Native `RewindGatewayService` static-method receiver |
| `apps/vscode-extension` | VS Code UI, `GatewayManager`, `SecretStorage` integration, bundled `graftcode-receiver` |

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

| Document | Topic |
| :--- | :--- |
| [Product Overview](docs/PRODUCT.md) | Vision, checkpoint concepts, and UX principles |
| [Architecture](docs/ARCHITECTURE.md) | Monorepo packages, trust boundaries, and concurrency |
| [Multi-Resource & SQLite](docs/RESOURCES.md) | Light vs. Deep coverage, SQLite WAL capture, sidecar isolation |
| [Safe Restoration](docs/RESTORATION.md) | Restore preview, safety checkpoints, journaling, and undo |
| [Security Model](docs/SECURITY.md) | Threat model, Windows Firewall rule, credential isolation |
| [GraftCode Gateway & MCP](docs/GRAFTCODE.md) | Gateway setup, bundled receiver, and all 13 native MCP tools |
| [AI Agent Setup](docs/AGENT_SETUP.md) | Client config for Antigravity, Cursor, Claude Code, Copilot |
| [Agent Safety Instructions](docs/AGENT_INSTRUCTIONS.md) | Guidance prompt for AI coding agents |
| [PostgreSQL & Supabase](docs/POSTGRESQL.md) | `pg_dump` adapter, SecretStorage, and current status |
| [Neon Serverless Postgres](docs/NEON.md) | PITR branch recovery design and current status |
| [SQLite Inventory Demo](examples/rewind-demo/README.md) | Reproducible code + SQLite recovery walkthrough |

---

## Known Limitations

- **No cross-resource atomicity**: Filesystem and SQLite restores execute sequentially with pre-restore safety backups; if an active writer holds a SQLite write lock, database restoration aborts cleanly.
- **Gateway network binding**: `gg.exe` v1.5.1 binds `0.0.0.0` / `[::]` without a `--host` flag. Database MCP tools remain disabled (`REWIND_ALLOW_DB_MCP=1` withheld) until a Windows Firewall inbound block rule for ports `18080,18081` is verified, and any local process on the same machine can still reach localhost MCP endpoints while the Gateway is running.
- **Cloud & live verification**: PostgreSQL CLI backup/restore and Neon PITR branch recovery are implemented and unit-tested with mocks, but live provider verification is pending.
- **Dependency environments**: Restoring `package.json` or lockfiles restores the files only; it does not run `pnpm install` / `npm install`.

---

## Contributing and License

Contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, testing, and pull request guidelines.

Rewind is licensed under the [MIT License](LICENSE).

---

*Acknowledgments: Rewind was originally developed for Build Verse under PS11: AI Agents & MCP, powered by [GraftCode](https://github.com/grft-dev/graftcode-gateway).*
