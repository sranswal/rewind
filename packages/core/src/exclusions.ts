import { promises as fs } from 'node:fs';
import path from 'node:path';

const DEFAULT_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  'target',
  '.pnpm-store',
  '.npm',
  '.yarn',
  '.rewind',
  '.vscode-test',
]);

const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

const SECRET_FILE_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials.json',
  'secrets.json',
  'service-account.json',
]);

const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.secret']);

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegexSource(pattern: string): string {
  let result = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          result += '(?:.*/)?';
          i += 3;
          continue;
        }
        result += '.*';
        i += 2;
        continue;
      }
      result += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      result += '[^/]';
      i += 1;
      continue;
    }
    result += escapeRegex(ch);
    i += 1;
  }
  return result;
}

function compileGitignoreLine(rawLine: string): GitignoreRule | null {
  let line = rawLine.replace(/\r$/, '');
  if (!line || line.startsWith('#')) {
    return null;
  }

  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1);
  }

  line = line.trim();
  if (!line) return null;

  const dirOnly = line.endsWith('/');
  if (dirOnly) {
    line = line.slice(0, -1);
  }

  const anchored = line.startsWith('/');
  if (anchored) {
    line = line.slice(1);
  }

  const hasSlash = line.includes('/');
  const body = globToRegexSource(line);

  let pattern: string;
  if (anchored || hasSlash) {
    pattern = `^${body}(?:/.*)?$`;
  } else {
    pattern = `(?:^|/)${body}(?:/.*)?$`;
  }

  return {
    negated,
    dirOnly,
    anchored,
    regex: new RegExp(pattern),
  };
}

export class ExclusionMatcher {
  private readonly gitignoreRules: GitignoreRule[];

  constructor(gitignoreContent?: string, additionalPatterns: string[] = []) {
    this.gitignoreRules = [];
    const lines = [
      ...(gitignoreContent ? gitignoreContent.split('\n') : []),
      ...additionalPatterns,
    ];
    for (const line of lines) {
      const compiled = compileGitignoreLine(line);
      if (compiled) {
        this.gitignoreRules.push(compiled);
      }
    }
  }

  public static async fromWorkspaceRoot(
    workspaceRoot: string,
    additionalPatterns: string[] = [],
  ): Promise<ExclusionMatcher> {
    const gitignorePath = path.join(workspaceRoot, '.gitignore');
    try {
      const content = await fs.readFile(gitignorePath, 'utf8');
      return new ExclusionMatcher(content, additionalPatterns);
    } catch {
      return new ExclusionMatcher(undefined, additionalPatterns);
    }
  }

  public isDefaultExcluded(relativePosixPath: string, isDirectory: boolean): boolean {
    const segments = relativePosixPath.split('/');
    const baseName = segments[segments.length - 1] ?? '';

    if (isDirectory && DEFAULT_EXCLUDED_DIRS.has(baseName)) {
      return true;
    }

    // Also exclude if any parent directory segment is in DEFAULT_EXCLUDED_DIRS
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg && DEFAULT_EXCLUDED_DIRS.has(seg)) {
        return true;
      }
    }

    if (!isDirectory) {
      const lowerBase = baseName.toLowerCase();
      if (lowerBase === '.env' || (lowerBase.startsWith('.env.') && !ALLOWED_ENV_TEMPLATES.has(lowerBase))) {
        return true;
      }
      if (SECRET_FILE_NAMES.has(lowerBase)) {
        return true;
      }
      const ext = path.posix.extname(lowerBase);
      if (SECRET_EXTENSIONS.has(ext)) {
        return true;
      }
    }

    return false;
  }

  public isGitIgnored(relativePosixPath: string, isDirectory: boolean): boolean {
    let ignored = false;
    for (const rule of this.gitignoreRules) {
      if (rule.dirOnly && !isDirectory) {
        // If a rule is dir-only (e.g. `logs/`), it also matches anything inside `logs/`
        const matchedAsAncestor = rule.regex.test(relativePosixPath);
        if (!matchedAsAncestor) continue;
      }
      if (rule.regex.test(relativePosixPath)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }

  public shouldExclude(relativePosixPath: string, isDirectory: boolean): boolean {
    if (this.isDefaultExcluded(relativePosixPath, isDirectory)) {
      return true;
    }
    return this.isGitIgnored(relativePosixPath, isDirectory);
  }
}
