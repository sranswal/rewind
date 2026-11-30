# Rewind - AI Agent Setup Guide

Rewind exposes native MCP tools via **GraftCode Gateway** using Streamable HTTP (`/mcp`).

## 1. Start GraftCode Gateway

From the **AI Agent Connection** view in VS Code, click **Start Gateway** (or run `pnpm gateway` in a terminal).

Default endpoints:
- **MCP Streamable HTTP**: `http://127.0.0.1:18080/mcp`
- **GraftCode Vision UI**: `http://localhost:18080`

## 2. Connect Your AI Coding Agent

Run **Rewind: Connect an AI Agent** in VS Code, or configure your client manually:

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "rewind": {
      "url": "http://127.0.0.1:18080/mcp"
    }
  }
}
```

### Claude Code (`.mcp.json` or CLI)
```bash
claude mcp add --transport http rewind http://127.0.0.1:18080/mcp
```
```json
{
  "mcpServers": {
    "rewind": {
      "type": "http",
      "url": "http://127.0.0.1:18080/mcp"
    }
  }
}
```

### VS Code Copilot (`.vscode/mcp.json`)
```json
{
  "servers": {
    "rewind": {
      "type": "http",
      "url": "http://127.0.0.1:18080/mcp"
    }
  }
}
```

### Antigravity (`~/.gemini/antigravity/mcp_config.json`)
```json
{
  "mcpServers": {
    "rewind": {
      "serverUrl": "http://127.0.0.1:18080/mcp"
    }
  }
}
```

## 3. Distinguish Connection States

- **Gateway Running**: `gg.exe` is active on `127.0.0.1:18080` and `tools/list` returns the 13 native MCP methods.
- **MCP Configured**: Your client's MCP config file contains the `rewind` entry. Configuration alone does not guarantee the agent will invoke Rewind automatically on every task.
- **Agent Using Rewind**: The agent actively calls `getWorkspaceStatus`, `createCheckpoint`, or `requestRestore` during its workflow.

## 4. Share Agent Safety Instructions

Run **Rewind: Copy Agent Safety Instructions** to copy [AGENT_INSTRUCTIONS.md](AGENT_INSTRUCTIONS.md) or append it to `AGENTS.md` with explicit approval. Note that instructions are guidance for the agent, not an enforceable security control.
