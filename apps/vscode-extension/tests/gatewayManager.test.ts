import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GATEWAY_FIREWALL_RULE_NAME,
  GatewayManager,
  parseNetshFirewallRuleOutput,
} from '../src/gatewayManager.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-gw-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('parseNetshFirewallRuleOutput', () => {
  const baseRule = [
    `Rule Name:                            ${GATEWAY_FIREWALL_RULE_NAME}`,
    'Enabled:                              Yes',
    'Direction:                            In',
    'Profiles:                             Domain,Private,Public',
    'LocalPort:                            18080,18081',
    'RemoteIP:                             Any',
    'Protocol:                             TCP',
    'Action:                               Block',
  ].join('\n');

  it('accepts a valid enabled inbound block rule covering both ports', () => {
    expect(parseNetshFirewallRuleOutput(baseRule, 18080, 18081)).toEqual({
      present: true,
      valid: true,
    });
  });

  it('rejects a disabled rule', () => {
    const disabled = baseRule.replace('Enabled:                              Yes', 'Enabled:                              No');
    const res = parseNetshFirewallRuleOutput(disabled, 18080, 18081);
    expect(res.present).toBe(true);
    expect(res.valid).toBe(false);
  });

  it('rejects an outbound or allow rule', () => {
    const outbound = baseRule.replace('Direction:                            In', 'Direction:                            Out');
    expect(parseNetshFirewallRuleOutput(outbound, 18080, 18081).valid).toBe(false);

    const allowRule = baseRule.replace('Action:                               Block', 'Action:                               Allow');
    expect(parseNetshFirewallRuleOutput(allowRule, 18080, 18081).valid).toBe(false);
  });

  it('rejects a rule that does not cover both Gateway ports', () => {
    const partialPorts = baseRule.replace('18080,18081', '18080');
    expect(parseNetshFirewallRuleOutput(partialPorts, 18080, 18081).valid).toBe(false);
  });

  it('reports absent when rule name is missing', () => {
    expect(parseNetshFirewallRuleOutput('No rules match the specified criteria.', 18080, 18081)).toEqual({
      present: false,
      valid: false,
      reason: 'Firewall rule not found.',
    });
  });
});

describe('GatewayManager configuration & secret isolation', () => {
  it('prefers SecretStorage project key over .env without exposing the secret', async () => {
    const dir = await makeTempDir();
    const envPath = path.join(dir, '.env');
    await fs.writeFile(envPath, 'GC_PROJECT_KEY=dotenv-secret-value\n', 'utf8');
    const receiverPkg = path.join(dir, 'package.json');
    await fs.writeFile(receiverPkg, '{"name":"rewind-graftcode"}\n', 'utf8');

    const mgr = new GatewayManager({
      port: 39180,
      httpPort: 39181,
      modulePackageJsonPath: receiverPkg,
      gatewayCwd: path.join(dir, 'gw-cwd'),
      envFileCandidates: [envPath],
      getProjectKey: async () => 'secret-storage-key-value',
    });

    const status = await mgr.getStatus();
    expect(status.hasProjectKey).toBe(true);
    expect(status.projectKeySource).toBe('secretStorage');
    expect(status.receiverFound).toBe(true);
    expect(JSON.stringify(status)).not.toContain('secret-storage-key-value');
    expect(JSON.stringify(status)).not.toContain('dotenv-secret-value');
  });

  it('reports missing project key cleanly when neither SecretStorage nor .env provides one', async () => {
    const dir = await makeTempDir();
    const receiverPkg = path.join(dir, 'package.json');
    await fs.writeFile(receiverPkg, '{"name":"rewind-graftcode"}\n', 'utf8');

    const originalEnv = process.env.GC_PROJECT_KEY;
    delete process.env.GC_PROJECT_KEY;
    try {
      const mgr = new GatewayManager({
        binaryPathSetting: process.execPath,
        port: 39182,
        httpPort: 39183,
        modulePackageJsonPath: receiverPkg,
        gatewayCwd: path.join(dir, 'gw-cwd'),
        envFileCandidates: [path.join(dir, 'nonexistent.env')],
        getProjectKey: async () => undefined,
      });

      const status = await mgr.getStatus();
      expect(status.hasProjectKey).toBe(false);
      expect(status.projectKeySource).toBe('missing');
      await expect(mgr.start()).rejects.toThrow(/GC_PROJECT_KEY is not configured/);
    } finally {
      if (originalEnv !== undefined) {
        process.env.GC_PROJECT_KEY = originalEnv;
      }
    }
  });
});
