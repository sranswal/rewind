# Rewind - Product Overview

**Git remembers your code. Rewind remembers your workspace.**  
*Build fearlessly. Rewind safely.*

## Problem Statement

Modern software development-especially alongside AI coding agents-modifies far more than Git-tracked source files. Developers routinely lose work in:
- Intermediate edits and experiments between Git commits
- Eligible untracked files and local scratch configurations
- Local SQLite databases altered by migrations or agent refactors

Git is intentionally designed for versioned source history, not continuous local workspace protection.

## Solution

Rewind is a local-first, multi-resource checkpoint and recovery system for software developers and AI coding agents. It complements Git without ever rewriting or interfering with Git history.

### Core Concepts

- **Major Checkpoints**: Meaningful milestones associated with workspace initialization, Git commits/merges, and explicit user milestones.
- **Minor Checkpoints**: Lightweight snapshots managed independently by Rewind (automatic on save, manual, or agent-triggered) that capture tracked and eligible untracked files.
- **Recovery Coverage**:
  - **Light checkpoints** (`coverage: 'light'`): Workspace files and eligible configuration.
  - **Deep checkpoints** (`coverage: 'deep'`): Workspace files plus registered database snapshots or recovery references (`SqliteAdapter` verified; `PostgresAdapter` and `NeonAdapter` implemented with live verification pending).

### User Experience Principles

1. **Local-First & Private**: Workspace contents are stored in a workspace-specific external directory (`~/.rewind/workspaces/<workspaceId>` or `REWIND_HOME`) using SHA-256 content-addressed storage, never inside the repository.
2. **Frictionless VS Code Integration**: Modal initialization prompt on trusted workspaces, native `viewsWelcome` sidebar onboarding, Activity Bar **Workspace Timeline**, **Protected Resources**, **AI Agent Connection**, and status bar readiness indicator.
3. **Honest Reporting**: Rewind never silently reports a `complete` snapshot if any eligible file failed to read or a symlink attempted to escape the workspace, and clearly distinguishes Light vs. Deep coverage.
4. **Agent-Ready via GraftCode**: Backend capabilities are exposed as plain TypeScript static methods on `RewindGatewayService` and hosted via GraftCode Gateway's native MCP endpoint (`/mcp`) for authorized workspaces, with human approval required for restoration.

## Planned Capabilities

- Automated retention and pruning policies for long-lived checkpoint stores
- Broader live cloud database verification (PostgreSQL and Neon)
- Additional database resource adapters
