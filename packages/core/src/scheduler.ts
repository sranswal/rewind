import path from 'node:path';
import { ExclusionMatcher } from './exclusions.js';
import type { Checkpoint } from './models.js';

export type SchedulerChangeKind = 'create' | 'change' | 'delete';

export interface TrackedChange {
  relativePath: string;
  kind: SchedulerChangeKind;
}

export interface CheckpointSchedulerOptions {
  quietPeriodMs?: number;
  maxDirtyIntervalMs?: number;
  enabled?: boolean;
  additionalExclusions?: string[];
  onCapture: (label: string) => Promise<Checkpoint | null>;
  onStateChange?: (state: SchedulerStateSnapshot) => void;
  onError?: (error: Error) => void;
}

export interface SchedulerStateSnapshot {
  enabled: boolean;
  paused: boolean;
  suspendedForRestore: boolean;
  isCapturing: boolean;
  pendingCount: number;
}

const DEPENDENCY_MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'requirements.txt',
  'poetry.lock',
  'Cargo.lock',
  'go.sum',
]);

export function generateDeterministicLabel(changes: TrackedChange[]): string {
  if (changes.length === 0) {
    return 'Workspace snapshot';
  }

  const uniquePaths = new Map<string, SchedulerChangeKind>();
  for (const ch of changes) {
    uniquePaths.set(ch.relativePath, ch.kind);
  }

  const paths = Array.from(uniquePaths.keys());
  const allManifests = paths.every((p) => DEPENDENCY_MANIFESTS.has(path.posix.basename(p)));
  if (allManifests) {
    return 'Updated dependency manifests';
  }

  const allMigrations = paths.every(
    (p) => p.includes('migration') || p.includes('migrations/'),
  );
  if (allMigrations) {
    return 'Modified database migration files';
  }

  if (uniquePaths.size === 1) {
    const [singlePath, kind] = Array.from(uniquePaths.entries())[0]!;
    if (kind === 'create') return `Added ${singlePath}`;
    if (kind === 'delete') return `Deleted ${singlePath}`;
    return `Updated ${singlePath}`;
  }

  const kinds = new Set(uniquePaths.values());
  if (kinds.size === 1) {
    const onlyKind = Array.from(kinds)[0]!;
    if (onlyKind === 'create') return `Added ${uniquePaths.size} files`;
    if (onlyKind === 'delete') return `Deleted ${uniquePaths.size} files`;
  }

  return `Updated ${uniquePaths.size} files`;
}

/**
 * Debounced, non-overlapping automatic checkpoint scheduler.
 * Captures saved filesystem state after a quiet period or maximum dirty interval.
 */
export class CheckpointScheduler {
  private quietPeriodMs: number;
  private maxDirtyIntervalMs: number;
  private enabled: boolean;
  private paused = false;
  private suspendedForRestore = false;
  private isCapturing = false;
  private dirtyDuringCapture = false;
  private disposed = false;

  private pendingChanges = new Map<string, SchedulerChangeKind>();
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  private maxDirtyTimer: ReturnType<typeof setTimeout> | undefined;
  private matcher: ExclusionMatcher;

  private readonly onCapture: (label: string) => Promise<Checkpoint | null>;
  private readonly onStateChange?: (state: SchedulerStateSnapshot) => void;
  private readonly onError?: (error: Error) => void;

  constructor(options: CheckpointSchedulerOptions, matcher?: ExclusionMatcher) {
    this.quietPeriodMs = Math.max(100, options.quietPeriodMs ?? 15_000);
    this.maxDirtyIntervalMs = Math.max(
      this.quietPeriodMs,
      options.maxDirtyIntervalMs ?? 120_000,
    );
    this.enabled = options.enabled ?? true;
    this.matcher = matcher ?? new ExclusionMatcher(undefined, options.additionalExclusions);
    this.onCapture = options.onCapture;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  public setMatcher(matcher: ExclusionMatcher): void {
    this.matcher = matcher;
  }

  public updateConfig(config: {
    enabled?: boolean;
    quietPeriodMs?: number;
    maxDirtyIntervalMs?: number;
  }): void {
    if (config.enabled !== undefined) {
      this.enabled = config.enabled;
    }
    if (config.quietPeriodMs !== undefined) {
      this.quietPeriodMs = Math.max(100, config.quietPeriodMs);
    }
    if (config.maxDirtyIntervalMs !== undefined) {
      this.maxDirtyIntervalMs = Math.max(this.quietPeriodMs, config.maxDirtyIntervalMs);
    }
    if (!this.enabled) {
      this.clearTimers();
    }
    this.emitState();
  }

  public getState(): SchedulerStateSnapshot {
    return {
      enabled: this.enabled,
      paused: this.paused,
      suspendedForRestore: this.suspendedForRestore,
      isCapturing: this.isCapturing,
      pendingCount: this.pendingChanges.size,
    };
  }

  public pause(): void {
    this.paused = true;
    this.clearTimers();
    this.emitState();
  }

  public resume(): void {
    this.paused = false;
    if (this.pendingChanges.size > 0 && this.isActive()) {
      this.scheduleTimers();
    }
    this.emitState();
  }

  public suspendForRestore(): void {
    this.suspendedForRestore = true;
    this.clearTimers();
    this.pendingChanges.clear();
    this.dirtyDuringCapture = false;
    this.emitState();
  }

  public resumeAfterRestore(): void {
    this.suspendedForRestore = false;
    this.pendingChanges.clear();
    this.dirtyDuringCapture = false;
    this.emitState();
  }

  private isActive(): boolean {
    return !this.disposed && this.enabled && !this.paused && !this.suspendedForRestore;
  }

  public notifyChange(relativePosixPath: string, kind: SchedulerChangeKind = 'change'): void {
    if (!this.isActive()) {
      return;
    }

    const normalized = relativePosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || this.matcher.shouldExclude(normalized, false)) {
      return;
    }

    this.pendingChanges.set(normalized, kind);

    if (this.isCapturing) {
      this.dirtyDuringCapture = true;
      this.emitState();
      return;
    }

    this.scheduleTimers();
    this.emitState();
  }

  private scheduleTimers(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
    }
    this.quietTimer = setTimeout(() => {
      void this.flush();
    }, this.quietPeriodMs);

    if (!this.maxDirtyTimer) {
      this.maxDirtyTimer = setTimeout(() => {
        void this.flush();
      }, this.maxDirtyIntervalMs);
    }
  }

  private clearTimers(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }
    if (this.maxDirtyTimer) {
      clearTimeout(this.maxDirtyTimer);
      this.maxDirtyTimer = undefined;
    }
  }

  public async flush(): Promise<Checkpoint | null> {
    if (!this.isActive() || this.isCapturing || this.pendingChanges.size === 0) {
      return null;
    }

    this.clearTimers();
    const batch = Array.from(this.pendingChanges.entries()).map(([relativePath, kind]) => ({
      relativePath,
      kind,
    }));
    this.pendingChanges.clear();
    this.dirtyDuringCapture = false;
    this.isCapturing = true;
    this.emitState();

    const label = generateDeterministicLabel(batch);
    let result: Checkpoint | null = null;

    try {
      result = await this.onCapture(label);
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.isCapturing = false;
      if (this.dirtyDuringCapture && this.pendingChanges.size > 0 && this.isActive()) {
        this.dirtyDuringCapture = false;
        this.scheduleTimers();
      }
      this.emitState();
    }

    return result;
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  public dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.pendingChanges.clear();
  }
}
