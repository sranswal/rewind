# Contributing to Rewind

Thank you for your interest in contributing to **Rewind**.

## Prerequisites

- **Node.js** `>= 20.0.0` (Node `22.5+` / `24.x` recommended for `node:sqlite`)
- **pnpm** `>= 9.0.0`
- **VS Code** `>= 1.90.0` (for extension testing)

## Local Setup

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

## Verification Before Opening a Pull Request

Run the full check suite from the repository root:

```powershell
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

If your changes affect the VS Code extension or bundled `graftcode-receiver`, also verify VSIX packaging:

```powershell
Push-Location apps/vscode-extension
pnpm exec vsce ls --no-dependencies
pnpm exec vsce package --no-dependencies --out ../../releases/rewind-vscode-0.2.0.vsix
Pop-Location
```

## Guidelines

- Keep `@rewind/core` and `@rewind/storage` free of `vscode` API imports.
- Never commit `.env` files, `GC_PROJECT_KEY`, database credentials, or `.rewind/` checkpoint data.
- Preserve existing safety boundaries (no arbitrary path access or unapproved `applyRestore` via MCP).
- Add focused Vitest unit tests for any new or modified behavior.
