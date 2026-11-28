import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot } from './snapshotter.js';

export interface EnvSwitchPreview {
  relativePath: string;
  keyName: string;
  keyExists: boolean;
  fileExists: boolean;
  fileSha256: string | null;
}

const ALLOWED_ENV_FILES = new Set(['.env', '.env.local', '.env.development', '.env.development.local']);

function assertSafeEnvFilePath(workspaceRoot: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const baseName = path.posix.basename(normalized);
  if (
    !normalized ||
    normalized.includes('..') ||
    path.isAbsolute(relativePath) ||
    !ALLOWED_ENV_FILES.has(baseName)
  ) {
    throw new Error(
      `Unsafe or unsupported env configuration path "${relativePath}". Allowed filenames: ${Array.from(ALLOWED_ENV_FILES).join(', ')}`,
    );
  }
  const fullPath = path.resolve(workspaceRoot, ...normalized.split('/'));
  if (!isPathInsideRoot(path.resolve(workspaceRoot), fullPath)) {
    throw new Error(`Env path resolves outside workspace: ${relativePath}`);
  }
  return fullPath;
}

export async function previewEnvKeySwitch(
  workspaceRoot: string,
  relativePath: string,
  keyName: string,
): Promise<EnvSwitchPreview> {
  if (!/^[A-Z0-9_]+$/.test(keyName)) {
    throw new Error(`Invalid environment variable key name: ${keyName}`);
  }
  const fullPath = assertSafeEnvFilePath(workspaceRoot, relativePath);
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to modify symlinked env file: ${relativePath}`);
  }

  if (!stat) {
    return {
      relativePath,
      keyName,
      keyExists: false,
      fileExists: false,
      fileSha256: null,
    };
  }

  const raw = await fs.readFile(fullPath, 'utf8');
  const sha = createHash('sha256').update(raw, 'utf8').digest('hex');
  const keyRegex = new RegExp(`^\\s*${keyName}\\s*=`, 'm');
  return {
    relativePath,
    keyName,
    keyExists: keyRegex.test(raw),
    fileExists: true,
    fileSha256: sha,
  };
}

/**
 * Atomically updates a single key in an env file without printing or logging its value.
 * Preserves unrelated keys and formatting, and rejects concurrent file modifications.
 */
export async function applyEnvKeySwitch(
  workspaceRoot: string,
  preview: EnvSwitchPreview,
  newValue: string,
  options: { approved: boolean },
): Promise<{ previousValue?: string }> {
  if (!options.approved) {
    throw new Error('Explicit user approval is required before switching application connection.');
  }
  if (/[\r\n]/.test(newValue)) {
    throw new Error('Connection value cannot contain newline characters.');
  }

  const fullPath = assertSafeEnvFilePath(workspaceRoot, preview.relativePath);
  const current = await previewEnvKeySwitch(workspaceRoot, preview.relativePath, preview.keyName);
  if (current.fileSha256 !== preview.fileSha256) {
    throw new Error(
      `Env file "${preview.relativePath}" was modified concurrently since preview; aborting switch.`,
    );
  }

  let previousValue: string | undefined;
  let updatedContent: string;

  if (!current.fileExists) {
    updatedContent = `${preview.keyName}=${newValue}\n`;
  } else {
    const raw = await fs.readFile(fullPath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    let replaced = false;
    const nextLines = lines.map((line) => {
      const match = line.match(new RegExp(`^(\\s*${preview.keyName}\\s*=)(.*)$`));
      if (match && !replaced) {
        replaced = true;
        previousValue = match[2]!.trim().replace(/^["']|["']$/g, '');
        return `${match[1]}${newValue}`;
      }
      return line;
    });

    if (!replaced) {
      if (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
        nextLines.splice(nextLines.length - 1, 0, `${preview.keyName}=${newValue}`);
      } else {
        nextLines.push(`${preview.keyName}=${newValue}`);
      }
    }
    updatedContent = nextLines.join(eol);
  }

  const tempPath = `${fullPath}.rewind-tmp-${process.pid}-${Date.now()}`;
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  try {
    await fs.writeFile(tempPath, updatedContent, 'utf8');
    await fs.rename(tempPath, fullPath);
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }

  return { previousValue };
}
