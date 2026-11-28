# Changelog

## 0.2.0

- Added native VS Code onboarding, **Workspace Timeline**, **Protected Resources**, and **AI Agent Connection** views.
- Added automatic debounced minor checkpoints on file saves and Git commit/merge major milestones.
- Added native diff preview, selective file restoration, pre-restore safety checkpoints, and undo.
- Added coordinated WAL-mode SQLite backup and restoration via `node:sqlite` (`Deep` checkpoints).
- Added experimental `PostgresAdapter` and `NeonAdapter` with `vscode.SecretStorage` credential isolation.
- Bundled self-contained `graftcode-receiver` (`rewind-graftcode`) inside the VSIX with 13 native GraftCode MCP tools and `SecretStorage` configuration for `GC_PROJECT_KEY`.
- Hardened `GatewayManager` working directory isolation (`~/.rewind/gateway`) and Windows Firewall rule verification.
