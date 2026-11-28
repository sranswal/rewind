# Rewind for VS Code

**Git remembers your code. Rewind remembers your workspace.**  
*Build fearlessly. Rewind safely.*

Rewind is a local-first checkpoint and recovery extension for VS Code and AI coding agents. It complements Git by capturing automatic filesystem checkpoints, coordinated SQLite database backups, and safe, human-approved restorations—without modifying your Git history.

## Key Features

- **Workspace Timeline**: Automatic minor checkpoints on file saves, Git commit/merge major milestones, and named manual checkpoints.
- **Native Diff Preview & Selective Restore**: Compare any checkpoint against your current workspace and restore all or selected files.
- **Safety Checkpoints & Undo**: Every restoration creates a pre-restore safety checkpoint so you can undo any restore.
- **SQLite Coordinated Recovery (Deep Checkpoints)**: Register local `.db` / `.sqlite` / `.sqlite3` files and capture consistent WAL-mode backups via `node:sqlite`.
- **AI Agent Integration (GraftCode MCP)**: Launch GraftCode Gateway (`gg.exe`) directly from VS Code, store `GC_PROJECT_KEY` in `vscode.SecretStorage`, and connect Antigravity, Cursor, Claude Code, or VS Code Copilot. External agents can request restorations, but only you can approve them in VS Code.

## Prerequisites & Resource Support

- **VS Code** `>= 1.90.0`
- **SQLite Deep Checkpoints**: Uses Node.js `node:sqlite` (Node `22.5+` / compatible Electron runtime). Implemented and verified.
- **PostgreSQL & Neon**: Adapters are implemented for isolated target recovery; live provider verification is pending.
- **AI Agent Gateway (Optional)**: [GraftCode Gateway (`gg.exe`) v1.5.1+](https://github.com/grft-dev/graftcode-gateway/releases) and a `GC_PROJECT_KEY` (configured via **Rewind: Configure GraftCode Project Key**). Basic filesystem and SQLite checkpointing work without GraftCode setup.

## Safety Notes

- Cross-resource (filesystem + database) restores are coordinated sequentially, not globally atomic.
- On Windows, `gg.exe` binds wildcard interfaces; database MCP tools remain disabled until a localhost-only Windows Firewall block rule is verified.

## License

Licensed under the [MIT License](LICENSE).
