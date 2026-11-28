import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GATEWAY_FIREWALL_RULE_NAME = 'Rewind GraftCode Gateway Localhost Only';

export type GatewayLifecycleState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'unhealthy'
  | 'port-conflict';

export type ProjectKeySource = 'secretStorage' | 'env' | 'dotenv' | 'missing';

export interface FirewallRuleInspection {
  present: boolean;
  valid: boolean;
  reason?: string;
}

export interface GatewayStatusSnapshot {
  state: GatewayLifecycleState;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  port: number;
  httpPort: number;
  mcpUrl: string;
  visionUrl: string;
  hasProjectKey: boolean;
  projectKeySource: ProjectKeySource;
  firewallRulePresent: boolean;
  firewallRuleDetail?: string;
  dbMcpEnabled: boolean;
  discoveredTools: string[];
  ownedByRewind: boolean;
  receiverFound: boolean;
  lastError?: string;
}

export interface GatewayManagerOptions {
  binaryPathSetting?: string;
  port: number;
  httpPort: number;
  modulePackageJsonPath: string;
  gatewayCwd: string;
  envFileCandidates: string[];
  getProjectKey?: () => Promise<string | undefined>;
  enableDbMcp?: boolean;
  onDidChange?: () => void;
}

async function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.once('listening', () => {
      server.close(() => resolve(false));
    });
    server.listen(port, '127.0.0.1');
  });
}

async function resolveProjectKey(
  getSecretKey: (() => Promise<string | undefined>) | undefined,
  envFileCandidates: string[],
): Promise<{ key: string | undefined; source: ProjectKeySource }> {
  if (getSecretKey) {
    try {
      const secretVal = (await getSecretKey())?.trim();
      if (secretVal) {
        return { key: secretVal, source: 'secretStorage' };
      }
    } catch {
      // Fall through to environment / .env
    }
  }

  if (process.env.GC_PROJECT_KEY?.trim()) {
    return { key: process.env.GC_PROJECT_KEY.trim(), source: 'env' };
  }

  for (const envPath of envFileCandidates) {
    try {
      const raw = await fs.readFile(envPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0 && trimmed.slice(0, idx).trim() === 'GC_PROJECT_KEY') {
          const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
          if (val) return { key: val, source: 'dotenv' };
        }
      }
    } catch {
      // Ignore missing .env
    }
  }

  return { key: undefined, source: 'missing' };
}

/**
 * Parses `netsh advfirewall firewall show rule name="..." verbose` output and verifies
 * that the rule is enabled, inbound, blocking, covers both Gateway ports, and applies to RemoteIP Any.
 */
export function parseNetshFirewallRuleOutput(
  stdout: string,
  port: number,
  httpPort: number,
): FirewallRuleInspection {
  if (!stdout.includes(GATEWAY_FIREWALL_RULE_NAME)) {
    return { present: false, valid: false, reason: 'Firewall rule not found.' };
  }

  const fields = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key && val) {
      fields.set(key, val);
    }
  }

  const enabled = fields.get('enabled')?.toLowerCase();
  if (enabled !== 'yes') {
    return { present: true, valid: false, reason: `Rule is disabled (Enabled=${fields.get('enabled') ?? 'unknown'}).` };
  }

  const direction = fields.get('direction')?.toLowerCase();
  if (direction !== 'in') {
    return { present: true, valid: false, reason: `Expected inbound rule, got Direction=${fields.get('direction') ?? 'unknown'}.` };
  }

  const action = fields.get('action')?.toLowerCase();
  if (action !== 'block') {
    return { present: true, valid: false, reason: `Expected Block action, got Action=${fields.get('action') ?? 'unknown'}.` };
  }

  const localPort = fields.get('localport') ?? '';
  const portTokens = localPort.split(',').map((p) => p.trim());
  const coversPorts =
    localPort.toLowerCase() === 'any' ||
    (portTokens.includes(String(port)) && portTokens.includes(String(httpPort)));
  if (!coversPorts) {
    return {
      present: true,
      valid: false,
      reason: `Rule LocalPort (${localPort || 'none'}) does not cover ports ${port} and ${httpPort}.`,
    };
  }

  const remoteIp = fields.get('remoteip')?.toLowerCase() ?? '';
  if (remoteIp && remoteIp !== 'any') {
    return {
      present: true,
      valid: false,
      reason: `Expected RemoteIP=Any, got RemoteIP=${fields.get('remoteip')}.`,
    };
  }

  return { present: true, valid: true };
}

export class GatewayManager {
  private child: ChildProcess | null = null;
  private state: GatewayLifecycleState = 'stopped';
  private discoveredTools: string[] = [];
  private lastError: string | undefined;
  private options: GatewayManagerOptions;

  constructor(options: GatewayManagerOptions) {
    this.options = options;
  }

  public updateOptions(partial: Partial<GatewayManagerOptions>): void {
    this.options = { ...this.options, ...partial };
    this.options.onDidChange?.();
  }

  public async detectBinary(): Promise<{ binaryPath: string | null; version: string | null }> {
    const candidates: string[] = [];
    if (this.options.binaryPathSetting?.trim()) {
      candidates.push(this.options.binaryPathSetting.trim());
    }
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA;
      if (localAppData) {
        candidates.push(path.join(localAppData, 'graftcode', 'bin', 'gg.exe'));
      }
    }

    let resolvedPath: string | null = null;
    for (const c of candidates) {
      const exists = await fs
        .stat(c)
        .then((s) => s.isFile())
        .catch(() => false);
      if (exists) {
        resolvedPath = c;
        break;
      }
    }

    if (!resolvedPath) {
      const locator = process.platform === 'win32' ? 'where.exe' : 'which';
      const binName = process.platform === 'win32' ? 'gg.exe' : 'gg';
      try {
        const { stdout } = await execFileAsync(locator, [binName], {
          timeout: 3000,
          windowsHide: true,
        });
        const found = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        if (found) resolvedPath = found;
      } catch {
        // Not on PATH
      }
    }

    let version: string | null = null;
    const graftcodeCacheDir = path.join(this.options.gatewayCwd, '.graftcode');
    const cacheVersions = await fs.readdir(graftcodeCacheDir).catch(() => []);
    const sorted = cacheVersions.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort().reverse();
    if (sorted[0]) {
      version = `v${sorted[0]}`;
    } else if (resolvedPath) {
      version = 'installed (version unknown until first run)';
    }

    return { binaryPath: resolvedPath, version };
  }

  public async inspectFirewallRule(): Promise<FirewallRuleInspection> {
    if (process.platform !== 'win32') {
      return { present: false, valid: false, reason: 'Windows Firewall check only applies on Windows.' };
    }
    try {
      const { stdout } = await execFileAsync(
        'netsh',
        ['advfirewall', 'firewall', 'show', 'rule', `name=${GATEWAY_FIREWALL_RULE_NAME}`, 'verbose'],
        { timeout: 3000, windowsHide: true },
      );
      return parseNetshFirewallRuleOutput(stdout, this.options.port, this.options.httpPort);
    } catch {
      return { present: false, valid: false, reason: 'Firewall rule not found.' };
    }
  }

  public async checkFirewallRule(): Promise<boolean> {
    const inspection = await this.inspectFirewallRule();
    return inspection.valid;
  }

  public async probeMcpHealth(): Promise<{ healthy: boolean; tools: string[]; error?: string }> {
    const url = `http://127.0.0.1:${this.options.port}/mcp`;
    try {
      const initRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'rewind-vscode-health', version: '1.0.0' },
          },
        }),
        signal: AbortSignal.timeout(2500),
      });

      if (!initRes.ok) {
        return { healthy: false, tools: [], error: `HTTP ${initRes.status}` };
      }

      const sid = initRes.headers.get('mcp-session-id');
      const toolsRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(sid ? { 'Mcp-Session-Id': sid } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        signal: AbortSignal.timeout(2500),
      });

      if (!toolsRes.ok) {
        return { healthy: false, tools: [], error: `tools/list HTTP ${toolsRes.status}` };
      }
      const data = (await toolsRes.json()) as { result?: { tools?: Array<{ name: string }> } };
      const tools = (data.result?.tools ?? []).map((t) => t.name);
      return { healthy: true, tools };
    } catch (error) {
      return {
        healthy: false,
        tools: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async getStatus(): Promise<GatewayStatusSnapshot> {
    const [{ binaryPath, version }, keyResult, firewall, receiverFound] = await Promise.all([
      this.detectBinary(),
      resolveProjectKey(this.options.getProjectKey, this.options.envFileCandidates),
      this.inspectFirewallRule(),
      fs
        .stat(this.options.modulePackageJsonPath)
        .then((s) => s.isFile())
        .catch(() => false),
    ]);

    const mcpHealth = await this.probeMcpHealth();
    if (mcpHealth.healthy) {
      this.state = 'running';
      this.discoveredTools = mcpHealth.tools;
      this.lastError = undefined;
    } else if (this.child && this.state === 'starting') {
      // Keep starting state while process boots
    } else if (this.child) {
      this.state = 'unhealthy';
      this.lastError = mcpHealth.error;
    } else {
      const portBusy = await isPortInUse(this.options.port);
      if (portBusy) {
        this.state = 'port-conflict';
        this.lastError = `Port ${this.options.port} is already in use by another process.`;
      } else {
        this.state = 'stopped';
        this.discoveredTools = [];
      }
    }

    return {
      state: this.state,
      installed: binaryPath !== null,
      binaryPath,
      version,
      port: this.options.port,
      httpPort: this.options.httpPort,
      mcpUrl: `http://127.0.0.1:${this.options.port}/mcp`,
      visionUrl: `http://localhost:${this.options.port}`,
      hasProjectKey: Boolean(keyResult.key),
      projectKeySource: keyResult.source,
      firewallRulePresent: firewall.valid,
      firewallRuleDetail: firewall.reason,
      dbMcpEnabled: Boolean(this.options.enableDbMcp && firewall.valid),
      discoveredTools: this.discoveredTools,
      ownedByRewind: this.child !== null,
      receiverFound,
      lastError: this.lastError,
    };
  }

  public async start(): Promise<GatewayStatusSnapshot> {
    const current = await this.getStatus();
    if (current.state === 'running') {
      return current;
    }
    if (current.state === 'port-conflict') {
      throw new Error(current.lastError ?? `Port ${this.options.port} is already in use.`);
    }
    if (!current.binaryPath) {
      throw new Error(
        'GraftCode Gateway (gg.exe) not found. Install v1.5.1+ from https://github.com/grft-dev/graftcode-gateway/releases or set rewind.gateway.binaryPath.',
      );
    }

    const keyResult = await resolveProjectKey(
      this.options.getProjectKey,
      this.options.envFileCandidates,
    );
    if (!keyResult.key) {
      throw new Error(
        'GC_PROJECT_KEY is not configured. Run "Rewind: Configure GraftCode Project Key" to store it securely in VS Code SecretStorage.',
      );
    }

    const moduleExists = await fs
      .stat(this.options.modulePackageJsonPath)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!moduleExists) {
      throw new Error(
        `Bundled GraftCode receiver module not found at ${this.options.modulePackageJsonPath}. Reinstall the Rewind extension or run pnpm build.`,
      );
    }

    await fs.mkdir(this.options.gatewayCwd, { recursive: true });

    this.state = 'starting';
    this.lastError = undefined;
    this.options.onDidChange?.();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GC_PROJECT_KEY: keyResult.key,
    };
    if (this.options.enableDbMcp && current.firewallRulePresent) {
      env.REWIND_ALLOW_DB_MCP = '1';
    } else {
      delete env.REWIND_ALLOW_DB_MCP;
    }

    const args = [
      '--runtime',
      'nodejs',
      '--modules',
      this.options.modulePackageJsonPath,
      '--port',
      String(this.options.port),
      '--httpPort',
      String(this.options.httpPort),
      '--gatewayName',
      'rewind-local',
      '--verbosity',
      'warning',
    ];

    const proc = spawn(current.binaryPath, args, {
      cwd: this.options.gatewayCwd,
      env,
      windowsHide: true,
      stdio: 'ignore',
    });

    this.child = proc;
    proc.once('exit', (code) => {
      if (this.child === proc) {
        this.child = null;
        this.state = 'stopped';
        if (code && code !== 0) {
          this.lastError = `Gateway exited with code ${code}`;
        }
        this.options.onDidChange?.();
      }
    });

    // Poll health up to 25 seconds
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && this.child === proc) {
      const health = await this.probeMcpHealth();
      if (health.healthy) {
        this.state = 'running';
        this.discoveredTools = health.tools;
        this.options.onDidChange?.();
        return this.getStatus();
      }
      await new Promise((r) => setTimeout(r, 750));
    }

    return this.getStatus();
  }

  public async stop(): Promise<void> {
    if (!this.child) {
      this.state = 'stopped';
      this.options.onDidChange?.();
      return;
    }
    const proc = this.child;
    this.child = null;
    proc.kill('SIGTERM');
    this.state = 'stopped';
    this.discoveredTools = [];
    this.options.onDidChange?.();
  }

  public async restart(): Promise<GatewayStatusSnapshot> {
    await this.stop();
    await new Promise((r) => setTimeout(r, 400));
    return this.start();
  }

  public dispose(): void {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }
}
