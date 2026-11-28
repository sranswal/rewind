import { existsSync, watch, type FSWatcher, promises as fsPromises } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  createDefaultAdapterRegistry,
  NeonApiClient,
  parsePostgresConnectionString,
} from '@rewind/adapters';
import {
  applyEnvKeySwitch,
  CheckpointScheduler,
  ExclusionMatcher,
  getDefaultStorageRoot,
  previewEnvKeySwitch,
  redactSecrets,
  RewindEngine,
  toPosixPath,
  type Checkpoint,
  type CheckpointCoverage,
  type CheckpointKind,
  type CloudProviderType,
  type DeepCheckpointRequest,
  type RegisteredResourceConfig,
  type RestorePlan,
  type RestoreRequest,
} from '@rewind/core';
import { RewindAgentConnectionProvider } from './agentConnectionProvider.js';
import { runConnectAiAgentFlow } from './agentOnboarding.js';
import {
  buildCheckpointFileUri,
  CheckpointContentProvider,
  REWIND_CHECKPOINT_SCHEME,
} from './checkpointContentProvider.js';
import { GatewayManager } from './gatewayManager.js';
import { type ResourceTreeItem, RewindResourcesProvider } from './resourcesProvider.js';
import { VsCodeSecretCredentialProvider } from './secretStorageCredentials.js';
import { CheckpointTreeItem, RewindTimelineProvider } from './timelineProvider.js';

const PROMPT_DISMISSED_KEY = 'rewind.initPromptDismissed';

interface RewindConfigValues {
  autoEnabled: boolean;
  quietPeriodMs: number;
  maxDirtyIntervalMs: number;
  additionalPatterns: string[];
}

function readRewindConfig(): RewindConfigValues {
  const cfg = vscode.workspace.getConfiguration('rewind');
  const autoEnabled = cfg.get<boolean>('autoCheckpoint.enabled', true);
  const quietSec = Math.min(
    600,
    Math.max(2, cfg.get<number>('autoCheckpoint.quietPeriodSeconds', 15)),
  );
  const maxDirtySec = Math.min(
    3600,
    Math.max(quietSec, cfg.get<number>('autoCheckpoint.maxDirtyIntervalSeconds', 120)),
  );
  const additionalPatterns = cfg
    .get<string[]>('exclusions.additionalPatterns', [])
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    autoEnabled,
    quietPeriodMs: quietSec * 1000,
    maxDirtyIntervalMs: maxDirtySec * 1000,
    additionalPatterns,
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storageRoot = getDefaultStorageRoot();
  const registry = createDefaultAdapterRegistry();
  const credentialProvider = new VsCodeSecretCredentialProvider(context.secrets);
  let currentConfig = readRewindConfig();

  const engine = new RewindEngine({
    storageRoot,
    adapters: registry.list(),
    additionalExclusions: currentConfig.additionalPatterns,
    credentialProvider,
  });

  const outputChannel = vscode.window.createOutputChannel('Rewind');
  const timelineProvider = new RewindTimelineProvider(engine);
  const resourcesProvider = new RewindResourcesProvider(engine);

  const gwCfg = vscode.workspace.getConfiguration('rewind.gateway');
  const repoRootGuess = path.resolve(context.extensionPath, '..', '..');
  const bundledReceiverPkg = path.join(context.extensionPath, 'graftcode-receiver', 'package.json');
  const monorepoReceiverPkg = path.join(repoRootGuess, 'packages', 'graftcode', 'package.json');
  const modulePackageJsonPath = existsSync(bundledReceiverPkg)
    ? bundledReceiverPkg
    : monorepoReceiverPkg;
  const primaryFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const gatewayManager = new GatewayManager({
    binaryPathSetting: gwCfg.get<string>('binaryPath', ''),
    port: gwCfg.get<number>('port', 18080),
    httpPort: gwCfg.get<number>('httpPort', 18081),
    enableDbMcp: gwCfg.get<boolean>('enableDbMcp', false),
    modulePackageJsonPath,
    gatewayCwd: path.join(storageRoot, 'gateway'),
    getProjectKey: async () => context.secrets.get('rewind.gateway.gcProjectKey'),
    envFileCandidates: [
      ...(primaryFolder ? [path.join(primaryFolder, '.env')] : []),
      path.join(repoRootGuess, '.env'),
    ],
    onDidChange: () => {
      agentConnectionProvider.refresh();
    },
  });
  const agentConnectionProvider = new RewindAgentConnectionProvider(engine, gatewayManager);

  const contentProvider = new CheckpointContentProvider(engine);
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'rewind.createCheckpoint';

  let isPromptOpen = false;
  let transientActivity: 'creating' | 'restoring' | undefined;
  let lastCheckpointPartial = false;
  let indexWatcher: FSWatcher | undefined;
  let requestsWatcher: FSWatcher | undefined;
  let cpRequestsWatcher: FSWatcher | undefined;
  let watchedStoragePath: string | undefined;
  let refreshDebounce: ReturnType<typeof setTimeout> | undefined;
  let gitSyncDebounce: ReturnType<typeof setTimeout> | undefined;
  let fsWatcher: vscode.FileSystemWatcher | undefined;
  let gitWatcher: vscode.FileSystemWatcher | undefined;
  const promptedRequestIds = new Set<string>();
  const promptedCpRequestIds = new Set<string>();

  const getPrimaryWorkspaceRoot = (): string | undefined => {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  };

  const scheduler = new CheckpointScheduler({
    enabled: currentConfig.autoEnabled,
    quietPeriodMs: currentConfig.quietPeriodMs,
    maxDirtyIntervalMs: currentConfig.maxDirtyIntervalMs,
    additionalExclusions: currentConfig.additionalPatterns,
    onCapture: async (label) => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !vscode.workspace.isTrusted) return null;
      if (!(await engine.isInitialized(rootPath))) return null;

      transientActivity = 'creating';
      await updateStatusBar(rootPath);
      try {
        const cp = await engine.createCheckpointIfChanged(rootPath, {
          kind: 'minor',
          coverage: 'light',
          trigger: 'auto',
          label,
        });
        if (cp) {
          lastCheckpointPartial = cp.status === 'partial';
          outputChannel.appendLine(
            `[${new Date().toISOString()}] Auto-checkpoint ${cp.id}: "${cp.label}" (${cp.summary.fileCount} files, ${cp.status})`,
          );
          logSkippedFiles(outputChannel, cp);
        }
        return cp;
      } finally {
        transientActivity = undefined;
        await updateState();
      }
    },
    onStateChange: () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (rootPath) {
        void updateStatusBar(rootPath);
      }
    },
    onError: (err) => {
      outputChannel.appendLine(`[ERROR] Auto-checkpoint failed: ${err.message}`);
    },
  });

  const disposeStorageWatchers = (): void => {
    if (refreshDebounce) {
      clearTimeout(refreshDebounce);
      refreshDebounce = undefined;
    }
    indexWatcher?.close();
    indexWatcher = undefined;
    requestsWatcher?.close();
    requestsWatcher = undefined;
    cpRequestsWatcher?.close();
    cpRequestsWatcher = undefined;
    watchedStoragePath = undefined;
  };

  const disposeWorkspaceWatchers = (): void => {
    if (gitSyncDebounce) {
      clearTimeout(gitSyncDebounce);
      gitSyncDebounce = undefined;
    }
    fsWatcher?.dispose();
    fsWatcher = undefined;
    gitWatcher?.dispose();
    gitWatcher = undefined;
  };

  context.subscriptions.push(
    outputChannel,
    statusBarItem,
    vscode.window.registerTreeDataProvider('rewind.timeline', timelineProvider),
    vscode.window.registerTreeDataProvider('rewind.resources', resourcesProvider),
    vscode.window.registerTreeDataProvider('rewind.agentConnection', agentConnectionProvider),
    vscode.workspace.registerTextDocumentContentProvider(
      REWIND_CHECKPOINT_SCHEME,
      contentProvider,
    ),
    {
      dispose: () => {
        scheduler.dispose();
        gatewayManager.dispose();
        disposeStorageWatchers();
        disposeWorkspaceWatchers();
      },
    },
  );

  const checkPendingCheckpointRequests = async (rootPath: string): Promise<void> => {
    const pending = await engine.listPendingCheckpointRequests(rootPath);
    for (const req of pending) {
      if (promptedCpRequestIds.has(req.requestId)) continue;
      promptedCpRequestIds.add(req.requestId);
      const choice = await vscode.window.showInformationMessage(
        `Agent requested Deep checkpoint "${req.label}": "${req.reason}"`,
        'Approve & Capture',
        'Reject',
      );
      if (choice === 'Approve & Capture') {
        await handleCheckpointRequestApproval(rootPath, req, true);
      } else if (choice === 'Reject') {
        await handleCheckpointRequestApproval(rootPath, req, false);
      }
    }
  };

  const handleCheckpointRequestApproval = async (
    rootPath: string,
    req: DeepCheckpointRequest,
    approve: boolean,
  ): Promise<void> => {
    if (!approve) {
      await engine.rejectCheckpointRequest(rootPath, req.requestId, 'Rejected by user in VS Code');
      void vscode.window.showInformationMessage(`Rejected Deep checkpoint request ${req.requestId}.`);
      return;
    }
    try {
      const { checkpoint } = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Capturing approved Deep checkpoint "${req.label}"...`,
          cancellable: false,
        },
        async () => engine.approveCheckpointRequest(rootPath, req.requestId),
      );
      await updateState();
      void vscode.window.showInformationMessage(
        `Deep checkpoint ${checkpoint.id} captured (${checkpoint.status}).`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Deep checkpoint request failed: ${msg}`);
    }
  };

  const checkPendingRestoreRequests = async (rootPath: string): Promise<void> => {
    const pending = await engine.listPendingRestoreRequests(rootPath);
    for (const req of pending) {
      if (promptedRequestIds.has(req.requestId)) continue;
      promptedRequestIds.add(req.requestId);
      const choice = await vscode.window.showInformationMessage(
        `Agent requested restore to checkpoint ${req.checkpointId}: "${req.reason}"`,
        'Review Request',
        'Dismiss',
      );
      if (choice === 'Review Request') {
        await reviewAndHandleRestoreRequest(rootPath, req);
      }
    }
  };

  const ensureStorageWatchers = (storagePath: string, rootPath: string): void => {
    if (watchedStoragePath === storagePath && indexWatcher) {
      return;
    }
    disposeStorageWatchers();
    watchedStoragePath = storagePath;
    try {
      indexWatcher = watch(storagePath, (_eventType, filename) => {
        if (
          filename &&
          filename !== 'index.json' &&
          filename !== 'workspace.json' &&
          filename !== 'resources.json'
        ) {
          return;
        }
        if (refreshDebounce) clearTimeout(refreshDebounce);
        refreshDebounce = setTimeout(() => {
          void updateState();
        }, 250);
      });
    } catch {
      // Manual refresh remains available.
    }

    const requestsDir = path.join(storagePath, 'restore-requests');
    try {
      requestsWatcher = watch(requestsDir, () => {
        void checkPendingRestoreRequests(rootPath);
      });
    } catch {
      // Directory may not exist yet.
    }

    const cpRequestsDir = path.join(storagePath, 'checkpoint-requests');
    try {
      cpRequestsWatcher = watch(cpRequestsDir, () => {
        void checkPendingCheckpointRequests(rootPath);
      });
    } catch {
      // Directory may not exist yet.
    }
  };

  const ensureWorkspaceWatchers = async (rootPath: string): Promise<void> => {
    const matcher = await ExclusionMatcher.fromWorkspaceRoot(
      rootPath,
      currentConfig.additionalPatterns,
    );
    scheduler.setMatcher(matcher);

    if (!fsWatcher) {
      fsWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(rootPath, '**/*'),
      );
      const onFsEvent = (uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): void => {
        const rel = toPosixPath(path.relative(rootPath, uri.fsPath));
        if (!rel || rel.startsWith('..')) return;
        scheduler.notifyChange(rel, kind);
      };
      fsWatcher.onDidCreate((uri) => onFsEvent(uri, 'create'));
      fsWatcher.onDidChange((uri) => onFsEvent(uri, 'change'));
      fsWatcher.onDidDelete((uri) => onFsEvent(uri, 'delete'));
    }

    if (!gitWatcher) {
      gitWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(rootPath, '.git/{HEAD,packed-refs,refs/**}'),
      );
      const onGitEvent = (): void => {
        if (gitSyncDebounce) clearTimeout(gitSyncDebounce);
        gitSyncDebounce = setTimeout(() => {
          void (async () => {
            const milestone = await engine.syncGitMilestone(rootPath);
            if (milestone) {
              outputChannel.appendLine(
                `[${new Date().toISOString()}] Git milestone ${milestone.id} (${milestone.trigger}): "${milestone.label}"`,
              );
              await updateState();
            }
          })();
        }, 500);
      };
      gitWatcher.onDidCreate(onGitEvent);
      gitWatcher.onDidChange(onGitEvent);
      gitWatcher.onDidDelete(onGitEvent);
    }
  };

  const updateStatusBar = async (rootPath: string | undefined): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      statusBarItem.text = '$(lock) Rewind: Untrusted';
      statusBarItem.tooltip = 'Rewind is disabled in untrusted workspaces.';
      statusBarItem.command = undefined;
      statusBarItem.show();
      return;
    }

    if (!rootPath) {
      statusBarItem.hide();
      return;
    }

    const initialized = await engine.isInitialized(rootPath);
    if (!initialized) {
      statusBarItem.text = '$(shield) Rewind: Not Initialized';
      statusBarItem.tooltip = 'Click to initialize Rewind for this workspace.';
      statusBarItem.command = 'rewind.initialize';
      statusBarItem.show();
      return;
    }

    if (transientActivity === 'creating') {
      statusBarItem.text = '$(sync~spin) Rewind: Creating Checkpoint...';
      statusBarItem.tooltip = 'Capturing workspace checkpoint...';
      statusBarItem.command = undefined;
      statusBarItem.show();
      return;
    }

    if (transientActivity === 'restoring') {
      statusBarItem.text = '$(sync~spin) Rewind: Restoring...';
      statusBarItem.tooltip = 'Restoring workspace resources safely...';
      statusBarItem.command = undefined;
      statusBarItem.show();
      return;
    }

    const checkpoints = await engine.listCheckpoints(rootPath);
    const resources = await engine.listResources(rootPath);
    const schedState = scheduler.getState();
    const resNote =
      resources.length > 0
        ? `Files + ${resources.length} SQLite DB(s) registered`
        : 'Workspace files';

    if (lastCheckpointPartial) {
      statusBarItem.text = `$(warning) Rewind: Partial (${checkpoints.length})`;
      statusBarItem.tooltip = `Last checkpoint had skipped or failed resources (${resNote}).`;
    } else if (!schedState.enabled || schedState.paused) {
      statusBarItem.text = `$(debug-pause) Rewind: Paused (${checkpoints.length})`;
      statusBarItem.tooltip = `Automatic checkpoints paused (${resNote}). Click to create a manual checkpoint.`;
    } else {
      statusBarItem.text = `$(history) Rewind: Active (${checkpoints.length})`;
      statusBarItem.tooltip = `Automatic Light checkpoints active (${resNote}). Click to create a manual checkpoint.`;
    }
    statusBarItem.command = 'rewind.createCheckpoint';
    statusBarItem.show();
  };

  const updateState = async (): Promise<void> => {
    const rootPath = getPrimaryWorkspaceRoot();
    timelineProvider.setWorkspaceRoot(rootPath);
    resourcesProvider.setWorkspaceRoot(rootPath);
    agentConnectionProvider.setWorkspaceRoot(rootPath);

    if (!vscode.workspace.isTrusted || !rootPath) {
      disposeStorageWatchers();
      disposeWorkspaceWatchers();
      await vscode.commands.executeCommand('setContext', 'rewind.initialized', false);
      await vscode.commands.executeCommand('setContext', 'rewind.autoPaused', false);
      await updateStatusBar(rootPath);
      return;
    }

    const workspace = await engine.getWorkspace(rootPath);
    const initialized = workspace !== null;
    await vscode.commands.executeCommand('setContext', 'rewind.initialized', initialized);
    const schedState = scheduler.getState();
    await vscode.commands.executeCommand(
      'setContext',
      'rewind.autoPaused',
      schedState.paused || !schedState.enabled,
    );

    if (initialized && workspace) {
      ensureStorageWatchers(workspace.storagePath, rootPath);
      await ensureWorkspaceWatchers(rootPath);
      const checkpoints = await engine.listCheckpoints(rootPath, { limit: 1 });
      lastCheckpointPartial = checkpoints[0]?.status === 'partial';
    } else {
      disposeStorageWatchers();
      disposeWorkspaceWatchers();
    }

    await updateStatusBar(rootPath);
  };

  const ensureNoConflictingDirtyBuffers = async (
    rootPath: string,
    plan: RestorePlan,
  ): Promise<boolean> => {
    const affectedSet = new Set(
      plan.actions.filter((a) => a.type !== 'skip').map((a) => a.relativePath),
    );
    const dirtyDocs = vscode.workspace.textDocuments.filter((doc) => {
      if (!doc.isDirty || doc.isUntitled) return false;
      const rel = toPosixPath(path.relative(rootPath, doc.uri.fsPath));
      return affectedSet.has(rel);
    });

    if (dirtyDocs.length === 0) return true;

    const choice = await vscode.window.showWarningMessage(
      `${dirtyDocs.length} affected file(s) have unsaved changes in the editor. Save before restoring or cancel?`,
      { modal: true },
      'Save All & Continue',
      'Cancel',
    );
    if (choice !== 'Save All & Continue') {
      return false;
    }

    for (const doc of dirtyDocs) {
      const saved = await doc.save();
      if (!saved) {
        void vscode.window.showErrorMessage(`Could not save ${doc.fileName}. Restore aborted.`);
        return false;
      }
    }
    return true;
  };

  const confirmAndApplyRestore = async (
    rootPath: string,
    checkpoint: Checkpoint,
    plan: RestorePlan,
  ): Promise<boolean> => {
    const dbCount = plan.summary.databaseRestoreCount ?? 0;
    const totalOps =
      plan.summary.overwriteCount +
      plan.summary.createCount +
      plan.summary.deleteCount +
      dbCount;
    if (totalOps === 0) {
      void vscode.window.showInformationMessage(
        'Workspace already matches the selected resources in this checkpoint.',
      );
      return false;
    }

    const buffersOk = await ensureNoConflictingDirtyBuffers(rootPath, plan);
    if (!buffersOk) return false;

    const freshPlan = await engine.previewRestore(rootPath, checkpoint.id, {
      selectedPaths: plan.selectedPaths,
      selectedResourceIds: plan.selectedResourceIds,
      includeFilesystem: plan.includeFilesystem,
    });
    const freshDbCount = freshPlan.summary.databaseRestoreCount ?? 0;
    const dbDetail =
      freshDbCount > 0
        ? `\nSQLite databases to restore: ${freshDbCount}\nIMPORTANT: Stop any applications actively writing to the SQLite database before continuing.`
        : '';
    const warningsText =
      freshPlan.warnings.length > 0 ? `\n\nNotes:\n- ${freshPlan.warnings.join('\n- ')}` : '';

    const choice = await vscode.window.showWarningMessage(
      `Restore workspace to "${checkpoint.label}"?`,
      {
        modal: true,
        detail:
          `Files to modify: ${freshPlan.summary.overwriteCount}\n` +
          `Files to recreate: ${freshPlan.summary.createCount}\n` +
          `Files to remove: ${freshPlan.summary.deleteCount}` +
          dbDetail +
          `\n\nRewind will automatically create a pre-restore safety checkpoint so you can undo this restoration.` +
          warningsText,
      },
      'Restore Workspace',
      'Cancel',
    );

    if (choice !== 'Restore Workspace') {
      return false;
    }

    scheduler.suspendForRestore();
    transientActivity = 'restoring';
    await updateStatusBar(rootPath);

    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Restoring from "${checkpoint.label}"...`,
          cancellable: false,
        },
        async () => engine.applyRestore(rootPath, freshPlan, { approved: true }),
      );

      outputChannel.appendLine(
        `[${new Date().toISOString()}] Restore ${result.restoreId}: status=${result.status}, verified=${result.verificationStatus}, applied=${result.appliedCount}/${result.plannedCount}, safety=${result.safetyCheckpointId}`,
      );
      for (const fail of result.failedActions) {
        outputChannel.appendLine(`  [RESTORE ERROR] ${fail.relativePath}: ${fail.error}`);
      }
      for (const dbRes of result.databaseResults ?? []) {
        outputChannel.appendLine(
          `  [DB RESTORE] ${dbRes.resourceId}: ${dbRes.status} (integrity=${dbRes.integrityCheck ?? 'n/a'})${dbRes.error ? ` - ${dbRes.error}` : ''}`,
        );
      }

      if (result.status === 'succeeded') {
        void vscode.window.showInformationMessage(
          `Restored ${result.appliedCount} resource item(s) from "${checkpoint.label}". Safety checkpoint: ${result.safetyCheckpointId}.`,
        );
      } else {
        void vscode.window.showWarningMessage(
          `Restore completed with status "${result.status}" (${result.appliedCount}/${result.plannedCount} applied). See Rewind output.`,
        );
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outputChannel.appendLine(`[ERROR] Restore failed: ${message}`);
      void vscode.window.showErrorMessage(`Restore failed: ${message}`);
      return false;
    } finally {
      transientActivity = undefined;
      scheduler.resumeAfterRestore();
      await updateState();
    }
  };

  const reviewAndHandleRestoreRequest = async (
    rootPath: string,
    req: RestoreRequest,
  ): Promise<void> => {
    const plan = await engine.previewRestore(rootPath, req.checkpointId, {
      selectedPaths: req.selectedPaths,
      selectedResourceIds: req.selectedResourceIds,
      includeFilesystem: req.includeFilesystem,
    });
    const dbCount = plan.summary.databaseRestoreCount ?? 0;

    const choice = await vscode.window.showWarningMessage(
      `Approve agent restore request (${req.requestId})?`,
      {
        modal: true,
        detail:
          `Target checkpoint: ${req.checkpointId}\n` +
          `Reason: ${req.reason}\n\n` +
          `Modify: ${plan.summary.overwriteCount}, Recreate: ${plan.summary.createCount}, Remove: ${plan.summary.deleteCount}, Databases: ${dbCount}\n` +
          `A pre-restore safety checkpoint will be created automatically.`,
      },
      'Approve & Restore',
      'Reject Request',
    );

    if (choice === 'Approve & Restore') {
      const buffersOk = await ensureNoConflictingDirtyBuffers(rootPath, plan);
      if (!buffersOk) return;
      scheduler.suspendForRestore();
      transientActivity = 'restoring';
      await updateStatusBar(rootPath);
      try {
        const { result } = await engine.approveRestoreRequest(rootPath, req.requestId);
        void vscode.window.showInformationMessage(
          `Agent restore ${req.requestId} ${result.status} (${result.appliedCount} item(s)).`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Agent restore failed: ${msg}`);
      } finally {
        transientActivity = undefined;
        scheduler.resumeAfterRestore();
        await updateState();
      }
    } else if (choice === 'Reject Request') {
      await engine.rejectRestoreRequest(rootPath, req.requestId, 'Rejected by user in VS Code');
      void vscode.window.showInformationMessage(`Rejected agent restore request ${req.requestId}.`);
    }
  };

  const createManualCheckpointFlow = async (forcedCoverage?: CheckpointCoverage): Promise<void> => {
    if (!vscode.workspace.isTrusted) return;
    const rootPath = getPrimaryWorkspaceRoot();
    if (!rootPath) return;

    if (!(await engine.isInitialized(rootPath))) {
      await vscode.commands.executeCommand('rewind.initialize');
      return;
    }

    let coverage: CheckpointCoverage = forcedCoverage ?? 'light';
    if (!forcedCoverage) {
      const registered = await engine.listResources(rootPath);
      if (registered.length > 0) {
        const covPick = await vscode.window.showQuickPick(
          [
            {
              label: 'Light Checkpoint',
              description: 'Eligible workspace files and configuration',
              value: 'light' as CheckpointCoverage,
            },
            {
              label: 'Deep Checkpoint',
              description: `Workspace files + ${registered.length} registered resource(s)`,
              value: 'deep' as CheckpointCoverage,
            },
          ],
          { placeHolder: 'Select checkpoint coverage' },
        );
        if (!covPick) return;
        coverage = covPick.value;
      }
    }

    const label = await vscode.window.showInputBox({
      prompt: `Enter a label for this ${coverage} checkpoint`,
      placeHolder: coverage === 'deep' ? 'e.g., Before schema migration' : 'e.g., Before auth refactor',
      validateInput: (val) => (val.trim().length === 0 ? 'Checkpoint label is required' : null),
    });
    if (!label) return;

    const kindPick = await vscode.window.showQuickPick(
      [
        { label: 'Minor Checkpoint', description: 'Everyday workspace snapshot', value: 'minor' as CheckpointKind },
        { label: 'Major Checkpoint', description: 'Milestone workspace snapshot', value: 'major' as CheckpointKind },
      ],
      { placeHolder: 'Select checkpoint kind' },
    );
    if (!kindPick) return;

    transientActivity = 'creating';
    await updateStatusBar(rootPath);
    try {
      const checkpoint = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Creating ${coverage} ${kindPick.value} checkpoint...`,
          cancellable: false,
        },
        async () =>
          engine.createCheckpoint(rootPath, {
            kind: kindPick.value,
            coverage,
            trigger: 'manual',
            label,
          }),
      );
      lastCheckpointPartial = checkpoint.status === 'partial';
      const dbSummary =
        (checkpoint.summary.databaseCount ?? 0) > 0
          ? `, ${checkpoint.summary.databaseCount} DB(s)`
          : '';
      void vscode.window.showInformationMessage(
        `${coverage === 'deep' ? 'Deep' : 'Light'} checkpoint "${checkpoint.label}" created (${checkpoint.summary.fileCount} files${dbSummary}).`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to create checkpoint: ${message}`);
    } finally {
      transientActivity = undefined;
      await updateState();
    }
  };

  const maybePromptInitialization = async (): Promise<void> => {
    if (isPromptOpen) return;
    const rootPath = getPrimaryWorkspaceRoot();
    if (!rootPath || !vscode.workspace.isTrusted) return;
    if (await engine.isInitialized(rootPath)) return;
    if (context.workspaceState.get<boolean>(PROMPT_DISMISSED_KEY, false)) return;

    isPromptOpen = true;
    try {
      const choice = await vscode.window.showInformationMessage(
        'Initialize Rewind for this workspace?',
        {
          modal: true,
          detail:
            'Rewind creates local recovery checkpoints while you work, protecting your workspace beyond Git history.\n\n' +
            'Your checkpoints are stored locally. Your existing Git history remains untouched.\n\n' +
            'Build fearlessly. Rewind safely.',
        },
        'Initialize Rewind',
        'Not Now',
      );

      if (choice === 'Initialize Rewind') {
        await vscode.commands.executeCommand('rewind.initialize');
      } else if (choice === 'Not Now') {
        await context.workspaceState.update(PROMPT_DISMISSED_KEY, true);
      }
    } finally {
      isPromptOpen = false;
    }
  };

  const resolveCheckpointArg = async (
    arg?: Checkpoint | CheckpointTreeItem,
  ): Promise<Checkpoint | undefined> => {
    if (!arg) {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return undefined;
      const list = await engine.listCheckpoints(rootPath, { limit: 30 });
      if (list.length === 0) {
        void vscode.window.showInformationMessage('No checkpoints available.');
        return undefined;
      }
      const picked = await vscode.window.showQuickPick(
        list.map((cp) => ({
          label: cp.label,
          description: `${cp.id} · ${cp.coverage ?? 'light'} · ${cp.trigger} · ${cp.summary.fileCount} files`,
          cp,
        })),
        { placeHolder: 'Select a checkpoint' },
      );
      return picked?.cp;
    }
    return arg instanceof CheckpointTreeItem ? arg.checkpoint : arg;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('rewind.initialize', async () => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(
          'Rewind requires a trusted workspace before initializing.',
        );
        return;
      }
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) {
        void vscode.window.showWarningMessage('Open a workspace folder before initializing Rewind.');
        return;
      }

      try {
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Initializing Rewind and capturing initial checkpoint...',
            cancellable: false,
          },
          async () =>
            engine.initializeWorkspace(rootPath, {
              name: vscode.workspace.workspaceFolders?.[0]?.name,
              createInitialCheckpoint: true,
            }),
        );

        await context.workspaceState.update(PROMPT_DISMISSED_KEY, false);
        await updateState();

        if (result.alreadyInitialized) {
          void vscode.window.showInformationMessage(
            `Rewind is already initialized (Workspace ID: ${result.workspace.id}).`,
          );
          return;
        }

        const cp = result.initialCheckpoint;
        const fileCount = cp?.summary.fileCount ?? 0;
        outputChannel.appendLine(
          `[${new Date().toISOString()}] Initialized workspace ${result.workspace.id}`,
        );
        if (cp) logSkippedFiles(outputChannel, cp);
        void vscode.window.showInformationMessage(
          `Rewind initialized. Initial checkpoint captured ${fileCount} files.`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outputChannel.appendLine(`[ERROR] Initialization failed: ${message}`);
        void vscode.window.showErrorMessage(`Failed to initialize Rewind: ${message}`);
      }
    }),

    vscode.commands.registerCommand('rewind.createCheckpoint', () => createManualCheckpointFlow()),
    vscode.commands.registerCommand('rewind.createLightCheckpoint', () =>
      createManualCheckpointFlow('light'),
    ),
    vscode.commands.registerCommand('rewind.createDeepCheckpoint', () =>
      createManualCheckpointFlow('deep'),
    ),

    vscode.commands.registerCommand('rewind.addResource', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          {
            label: 'SQLite Database',
            description: 'Local .db / .sqlite / .sqlite3 file via online backup',
            cmd: 'rewind.registerSqliteDatabase',
          },
          {
            label: 'PostgreSQL Database',
            description: 'Development PostgreSQL or Supabase DB via pg_dump / pg_restore',
            cmd: 'rewind.registerPostgresDatabase',
          },
          {
            label: 'Neon Serverless Postgres',
            description: 'Neon project/branch via Neon API v2 PITR & isolated recovery branches',
            cmd: 'rewind.registerNeonDatabase',
          },
        ],
        { placeHolder: 'Select resource type to register with Rewind' },
      );
      if (pick) {
        await vscode.commands.executeCommand(pick.cmd);
      }
    }),

    vscode.commands.registerCommand('rewind.registerPostgresDatabase', async () => {
      if (!vscode.workspace.isTrusted) return;
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      if (!(await engine.isInitialized(rootPath))) {
        void vscode.window.showWarningMessage('Initialize Rewind before registering resources.');
        return;
      }

      const providerPick = await vscode.window.showQuickPick(
        [
          { label: 'PostgreSQL', value: 'postgres' as CloudProviderType },
          { label: 'Supabase (PostgreSQL)', value: 'supabase' as CloudProviderType },
        ],
        { placeHolder: 'Select PostgreSQL provider' },
      );
      if (!providerPick) return;

      const connUrl = await vscode.window.showInputBox({
        prompt: 'Enter direct PostgreSQL connection URL (stored in VS Code SecretStorage, never in workspace files)',
        placeHolder: 'postgresql://user:password@host:5432/dev_db?sslmode=require',
        password: true,
        validateInput: (val) => {
          try {
            parsePostgresConnectionString(val);
            return null;
          } catch (e) {
            return e instanceof Error ? e.message : 'Invalid PostgreSQL URL';
          }
        },
      });
      if (!connUrl) return;

      const parsed = parsePostgresConnectionString(connUrl);
      const displayName = await vscode.window.showInputBox({
        prompt: 'Display name for this PostgreSQL resource',
        value: `${providerPick.value}:${parsed.database}`,
      });
      if (!displayName) return;

      const schemasInput = await vscode.window.showInputBox({
        prompt: 'Optional comma-separated schemas to include (leave blank for all accessible schemas)',
        placeHolder: 'public',
      });
      if (schemasInput === undefined) return;
      const schemas = schemasInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const devConfirm = await vscode.window.showWarningMessage(
        `Confirm "${displayName}" (${parsed.host}/${parsed.database}) is a development database?`,
        {
          modal: true,
          detail:
            'Rewind only supports development databases and restores into isolated target databases by default.',
        },
        'Confirm Development DB',
        'Cancel',
      );
      if (devConfirm !== 'Confirm Development DB') return;

      try {
        const registered = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Validating connection to ${parsed.host}/${parsed.database}...`,
            cancellable: false,
          },
          async () =>
            engine.registerResource(rootPath, {
              resourceType: 'postgres',
              provider: providerPick.value,
              displayName,
              host: parsed.host,
              port: parsed.port,
              databaseName: parsed.database,
              username: parsed.username,
              sslMode: parsed.sslMode,
              schemas: schemas.length > 0 ? schemas : undefined,
              isDevelopmentConfirmed: true,
              recoveryPolicy: 'isolated-target-only',
              secretValue: connUrl,
            }),
        );
        await updateState();
        void vscode.window.showInformationMessage(
          `Registered PostgreSQL resource "${registered.displayName}". Credentials stored securely in VS Code SecretStorage.`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(
          `Failed to register PostgreSQL database: ${redactSecrets(msg, [connUrl])}`,
        );
      }
    }),

    vscode.commands.registerCommand('rewind.registerNeonDatabase', async () => {
      if (!vscode.workspace.isTrusted) return;
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      if (!(await engine.isInitialized(rootPath))) {
        void vscode.window.showWarningMessage('Initialize Rewind before registering resources.');
        return;
      }

      const apiKey = await vscode.window.showInputBox({
        prompt: 'Enter Neon API Key (stored in VS Code SecretStorage, never in workspace files)',
        password: true,
        validateInput: (val) => (val.trim().length === 0 ? 'Neon API key is required' : null),
      });
      if (!apiKey) return;

      try {
        const client = new NeonApiClient();
        const projects = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Discovering Neon projects...',
            cancellable: false,
          },
          async () => client.listProjects(apiKey.trim()),
        );
        if (projects.length === 0) {
          void vscode.window.showWarningMessage('No Neon projects found for this API key.');
          return;
        }

        const projectPick = await vscode.window.showQuickPick(
          projects.map((p) => ({ label: p.name, description: p.id, project: p })),
          { placeHolder: 'Select Neon project' },
        );
        if (!projectPick) return;

        const branches = await client.listBranches(apiKey.trim(), projectPick.project.id);
        const branchPick = await vscode.window.showQuickPick(
          branches.map((b) => ({
            label: b.name,
            description: `${b.id}${b.primary ? ' (primary)' : ''}`,
            branch: b,
          })),
          { placeHolder: 'Select source Neon branch' },
        );
        if (!branchPick) return;

        const dbs = await client.listDatabases(
          apiKey.trim(),
          projectPick.project.id,
          branchPick.branch.id,
        );
        const dbPick = await vscode.window.showQuickPick(
          dbs.map((d) => ({ label: d.name, description: `owner: ${d.owner_name}`, db: d })),
          { placeHolder: 'Select Neon database' },
        );
        if (!dbPick) return;

        const devConfirm = await vscode.window.showWarningMessage(
          `Confirm Neon branch "${branchPick.branch.name}" (${dbPick.db.name}) is a development database?`,
          {
            modal: true,
            detail:
              'Rewind records PITR recovery references and restores into new isolated recovery branches without overwriting the original branch.',
          },
          'Confirm Development DB',
          'Cancel',
        );
        if (devConfirm !== 'Confirm Development DB') return;

        const registered = await engine.registerResource(rootPath, {
          resourceType: 'neon',
          provider: 'neon',
          displayName: `neon:${projectPick.project.name}/${branchPick.branch.name}`,
          databaseName: dbPick.db.name,
          neonProjectId: projectPick.project.id,
          neonBranchId: branchPick.branch.id,
          neonBranchName: branchPick.branch.name,
          isDevelopmentConfirmed: true,
          recoveryPolicy: 'isolated-target-only',
          secretValue: apiKey.trim(),
        });
        await updateState();
        void vscode.window.showInformationMessage(
          `Registered Neon resource "${registered.displayName}". API key stored in VS Code SecretStorage.`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(
          `Failed to register Neon database: ${redactSecrets(msg, [apiKey])}`,
        );
      }
    }),

    vscode.commands.registerCommand('rewind.testResourceConnection', async (item?: ResourceTreeItem) => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !item?.config) return;
      const adapter = registry.get(item.config.resourceType);
      const workspace = await engine.getWorkspace(rootPath);
      if (!adapter?.validate || !workspace) return;

      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Testing connection for ${item.config.displayName}...`,
          cancellable: false,
        },
        async () => adapter.validate!(workspace, item.config!, credentialProvider),
      );
      if (result.valid) {
        void vscode.window.showInformationMessage(
          `Connection verified for "${item.config.displayName}".`,
        );
      } else {
        void vscode.window.showErrorMessage(
          `Connection failed for "${item.config.displayName}": ${result.reason ?? 'unknown error'}`,
        );
      }
    }),

    vscode.commands.registerCommand('rewind.updateResourceCredentials', async (item?: ResourceTreeItem) => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      let target: RegisteredResourceConfig | undefined = item?.config;
      if (!target) {
        const cloudRes = (await engine.listResources(rootPath)).filter((r) => Boolean(r.credentialRef));
        if (cloudRes.length === 0) {
          void vscode.window.showInformationMessage('No credentialed cloud resources registered.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          cloudRes.map((r) => ({ label: r.displayName, description: r.resourceType, r })),
          { placeHolder: 'Select resource to update credentials' },
        );
        target = pick?.r;
      }
      if (!target?.credentialRef) return;

      const secret = await vscode.window.showInputBox({
        prompt: `Enter new ${target.resourceType === 'neon' ? 'Neon API Key' : 'PostgreSQL connection URL'} for ${target.displayName}`,
        password: true,
      });
      if (!secret) return;

      await credentialProvider.setSecret(target.credentialRef, secret.trim());
      void vscode.window.showInformationMessage(
        `Updated credentials in SecretStorage for "${target.displayName}".`,
      );
    }),

    vscode.commands.registerCommand('rewind.inspectCloudRecovery', async () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      const checkpoints = (await engine.listCheckpoints(rootPath, { limit: 20 })).filter(
        (cp) => (cp.summary.cloudDatabaseCount ?? 0) > 0,
      );
      if (checkpoints.length === 0) {
        void vscode.window.showInformationMessage('No Deep checkpoints with cloud databases found.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        checkpoints.map((cp) => ({ label: cp.label, description: cp.id, cp })),
        { placeHolder: 'Select a checkpoint to inspect cloud recovery metadata' },
      );
      if (!pick) return;

      outputChannel.clear();
      outputChannel.appendLine(`=== Cloud Recovery Metadata: ${pick.cp.label} (${pick.cp.id}) ===`);
      for (const res of pick.cp.resources) {
        if (!res.cloudSnapshot) continue;
        const c = res.cloudSnapshot;
        outputChannel.appendLine(`Resource:    ${res.label} (${c.provider})`);
        outputChannel.appendLine(`Capture:     ${c.captureKind} (${res.status})`);
        outputChannel.appendLine(`Database:    ${c.databaseName}`);
        outputChannel.appendLine(`Recoverable: ${c.recoverable}`);
        if (c.neonRecoveryTimestamp) {
          outputChannel.appendLine(`PITR Time:   ${c.neonRecoveryTimestamp}`);
          outputChannel.appendLine(`Expires At:  ${c.retentionExpiresAt ?? 'unknown'}`);
        }
        if (c.sha256) {
          outputChannel.appendLine(`Backup SHA:  ${c.sha256}`);
        }
      }
      outputChannel.show(true);
    }),

    vscode.commands.registerCommand('rewind.restoreToIsolatedTarget', async () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !vscode.workspace.isTrusted) return;
      const checkpoints = (await engine.listCheckpoints(rootPath, { limit: 20 })).filter(
        (cp) => (cp.summary.cloudDatabaseCount ?? 0) > 0,
      );
      if (checkpoints.length === 0) {
        void vscode.window.showInformationMessage('No checkpoints with cloud database snapshots found.');
        return;
      }
      const cpPick = await vscode.window.showQuickPick(
        checkpoints.map((cp) => ({ label: cp.label, description: cp.id, cp })),
        { placeHolder: 'Select Deep checkpoint to recover into an isolated target' },
      );
      if (!cpPick) return;

      const plan = await engine.previewRestore(rootPath, cpPick.cp.id, {
        includeFilesystem: false,
      });
      const cloudActions = (plan.databaseActions ?? []).filter((d) => d.type === 'restore');
      if (cloudActions.length === 0) {
        void vscode.window.showWarningMessage(
          'No recoverable cloud database actions in this checkpoint (reference may be expired).',
        );
        return;
      }

      const cloudOptions: Record<string, { targetDatabaseUrl?: string; targetBranchName?: string; isolatedTarget: boolean }> = {};
      for (const act of cloudActions) {
        if (act.provider === 'neon') {
          const branchName = await vscode.window.showInputBox({
            prompt: `New isolated Neon recovery branch name for ${act.displayName}`,
            value: act.targetDatabaseOrBranch,
          });
          if (!branchName) return;
          cloudOptions[act.resourceId] = { targetBranchName: branchName, isolatedTarget: true };
        } else {
          const targetUrl = await vscode.window.showInputBox({
            prompt: `Enter isolated target PostgreSQL URL for ${act.displayName} (must NOT be the original DB)`,
            password: true,
          });
          if (!targetUrl) return;
          cloudOptions[act.resourceId] = { targetDatabaseUrl: targetUrl, isolatedTarget: true };
        }
      }

      const confirm = await vscode.window.showWarningMessage(
        `Recover cloud database(s) into isolated target(s)?`,
        {
          modal: true,
          detail:
            `Targets: ${cloudActions.map((a) => a.displayName).join(', ')}\n` +
            `Original database remains UNTOUCHED.\n` +
            `Note: Neon recovery creates a new branch & compute endpoint (subject to project limits/billing). Application .env is NOT switched automatically.`,
        },
        'Create Isolated Target',
        'Cancel',
      );
      if (confirm !== 'Create Isolated Target') return;

      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Creating isolated cloud recovery target...',
          cancellable: false,
        },
        async () => engine.applyRestore(rootPath, plan, { approved: true, cloudOptions }),
      );
      await updateState();
      const created = (result.databaseResults ?? [])
        .map((r) => r.isolatedTargetCreated)
        .filter(Boolean)
        .join(', ');
      if (result.status === 'succeeded') {
        void vscode.window.showInformationMessage(
          `Isolated cloud recovery succeeded (${created}). Original DB untouched. Update your local connection string to switch.`,
        );
      } else {
        void vscode.window.showWarningMessage(
          `Cloud recovery finished with status "${result.status}". See Rewind output channel.`,
        );
      }
    }),

    vscode.commands.registerCommand('rewind.registerSqliteDatabase', async () => {
      if (!vscode.workspace.isTrusted) return;
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      if (!(await engine.isInitialized(rootPath))) {
        void vscode.window.showWarningMessage('Initialize Rewind before registering resources.');
        return;
      }

      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        defaultUri: vscode.Uri.file(rootPath),
        openLabel: 'Register SQLite Database',
        filters: {
          'SQLite Databases': ['db', 'sqlite', 'sqlite3'],
          'All Files': ['*'],
        },
      });
      if (!uris || uris.length === 0) return;

      const selectedPath = uris[0]!.fsPath;
      const relPath = toPosixPath(path.relative(rootPath, selectedPath));
      if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
        void vscode.window.showErrorMessage(
          'Selected SQLite database must reside inside the authorized workspace.',
        );
        return;
      }

      const displayName = await vscode.window.showInputBox({
        prompt: 'Display name for this SQLite resource',
        value: path.posix.basename(relPath),
      });
      if (!displayName) return;

      try {
        const registered = await engine.registerResource(rootPath, {
          resourceType: 'sqlite',
          relativePath: relPath,
          displayName,
        });
        await updateState();
        void vscode.window.showInformationMessage(
          `Registered SQLite database "${registered.displayName}" (${registered.relativePath}). Deep checkpoints will capture its committed state via SQLite online backup.`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Failed to register SQLite database: ${msg}`);
      }
    }),

    vscode.commands.registerCommand('rewind.removeResource', async (item?: ResourceTreeItem) => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !item?.config) return;

      const confirm = await vscode.window.showWarningMessage(
        `Remove "${item.config.displayName}" from Rewind protection?`,
        {
          modal: true,
          detail:
            'This only removes the resource registration from Rewind. Your actual SQLite database file and historical backups will not be deleted.',
        },
        'Remove Registration',
        'Cancel',
      );
      if (confirm !== 'Remove Registration') return;

      if (item.config.credentialRef) {
        await credentialProvider.deleteSecret(item.config.credentialRef);
      }
      await engine.removeResource(rootPath, item.config.id);
      await updateState();
      void vscode.window.showInformationMessage(`Removed resource "${item.config.displayName}".`);
    }),

    vscode.commands.registerCommand('rewind.inspectResource', async (item?: ResourceTreeItem) => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath) return;
      if (!item) {
        const resources = await engine.listResources(rootPath);
        if (resources.length === 0) {
          void vscode.window.showInformationMessage('Only Workspace Files is currently registered.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          resources.map((r) => ({ label: r.displayName, description: r.relativePath, r })),
          { placeHolder: 'Select a resource to inspect' },
        );
        if (!pick) return;
        outputChannel.clear();
        outputChannel.appendLine(`=== Resource: ${pick.r.displayName} ===`);
        outputChannel.appendLine(`ID:   ${pick.r.id}`);
        outputChannel.appendLine(`Type: ${pick.r.resourceType}`);
        outputChannel.appendLine(`Path: ${pick.r.relativePath}`);
        outputChannel.show(true);
        return;
      }

      outputChannel.clear();
      outputChannel.appendLine(`=== Resource: ${item.label} ===`);
      outputChannel.appendLine(`ID:   ${item.resourceId}`);
      outputChannel.appendLine(`Type: ${item.resourceType}`);
      if (item.config) {
        outputChannel.appendLine(`Path: ${item.config.relativePath}`);
        outputChannel.appendLine(`Registered: ${item.config.registeredAt}`);
      }
      outputChannel.show(true);
    }),

    vscode.commands.registerCommand('rewind.pauseAutoCheckpoints', async () => {
      scheduler.pause();
      await updateState();
      void vscode.window.showInformationMessage('Rewind automatic checkpoints paused.');
    }),

    vscode.commands.registerCommand('rewind.resumeAutoCheckpoints', async () => {
      scheduler.resume();
      await updateState();
      void vscode.window.showInformationMessage('Rewind automatic checkpoints resumed.');
    }),

    vscode.commands.registerCommand('rewind.refreshTimeline', async () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (rootPath && (await engine.isInitialized(rootPath))) {
        await engine.syncGitMilestone(rootPath);
      }
      await updateState();
    }),

    vscode.commands.registerCommand(
      'rewind.inspectCheckpoint',
      async (arg?: Checkpoint | CheckpointTreeItem) => {
        const checkpoint = await resolveCheckpointArg(arg);
        if (!checkpoint) return;
        outputChannel.clear();
        outputChannel.appendLine(`=== Rewind Checkpoint: ${checkpoint.label} ===`);
        outputChannel.appendLine(`ID:           ${checkpoint.id}`);
        outputChannel.appendLine(`Workspace ID: ${checkpoint.workspaceId}`);
        outputChannel.appendLine(`Sequence:     #${checkpoint.sequence}`);
        outputChannel.appendLine(`Coverage:     ${checkpoint.coverage ?? 'light'}`);
        outputChannel.appendLine(`Kind:         ${checkpoint.kind} (trigger: ${checkpoint.trigger})`);
        outputChannel.appendLine(`Status:       ${checkpoint.status}`);
        outputChannel.appendLine(`Created At:   ${checkpoint.createdAt}`);
        outputChannel.appendLine(`Files:        ${checkpoint.summary.fileCount}`);
        outputChannel.appendLine(`Databases:    ${checkpoint.summary.databaseCount ?? 0}`);
        outputChannel.appendLine(`Total Bytes:  ${checkpoint.summary.totalBytes}`);
        outputChannel.appendLine(`Deduplicated: ${checkpoint.summary.deduplicatedCount}`);
        outputChannel.appendLine(`Excluded:     ${checkpoint.summary.excludedCount}`);
        outputChannel.appendLine(`Skipped:      ${checkpoint.summary.skippedCount}`);
        if (checkpoint.gitContext?.headCommit) {
          outputChannel.appendLine(
            `Git Context:  branch=${checkpoint.gitContext.branch ?? 'detached'} head=${checkpoint.gitContext.headCommit}`,
          );
          if (checkpoint.gitContext.commitMessage) {
            outputChannel.appendLine(`Commit Msg:   ${checkpoint.gitContext.commitMessage}`);
          }
        }
        for (const res of checkpoint.resources) {
          if (res.databaseSnapshot) {
            const db = res.databaseSnapshot;
            outputChannel.appendLine(
              `  [DB] ${db.databaseName} (${res.status}): ${db.tableCount} tables, ${db.size} bytes, journal=${db.journalMode}, integrity=${db.integrityCheck}, sha256=${db.sha256.slice(0, 12)}...`,
            );
          } else if (res.resourceType !== 'filesystem') {
            outputChannel.appendLine(
              `  [RESOURCE] ${res.label} (${res.status}): ${res.error ?? 'ok'}`,
            );
          }
        }
        if (checkpoint.deepReport) {
          outputChannel.appendLine(`Deep Note:    ${checkpoint.deepReport.consistencyNote}`);
        }
        logSkippedFiles(outputChannel, checkpoint);
        outputChannel.show(true);
      },
    ),

    vscode.commands.registerCommand(
      'rewind.compareWithCurrent',
      async (arg?: Checkpoint | CheckpointTreeItem) => {
        const rootPath = getPrimaryWorkspaceRoot();
        if (!rootPath) return;
        const checkpoint = await resolveCheckpointArg(arg);
        if (!checkpoint) return;

        const plan = await engine.previewRestore(rootPath, checkpoint.id);
        const changed = plan.actions.filter((a) => a.type !== 'skip');
        if (changed.length === 0) {
          void vscode.window.showInformationMessage(
            `Current workspace files match checkpoint "${checkpoint.label}".`,
          );
          return;
        }

        const picked = await vscode.window.showQuickPick(
          changed.map((a) => ({
            label: a.relativePath,
            description:
              a.type === 'overwrite'
                ? 'Modified'
                : a.type === 'create'
                  ? 'Deleted locally'
                  : 'Added locally',
            action: a,
          })),
          { placeHolder: `Compare files with "${checkpoint.label}"` },
        );
        if (!picked) return;

        const leftUri = buildCheckpointFileUri(rootPath, checkpoint.id, picked.action.relativePath);
        const rightUri = vscode.Uri.file(
          path.join(rootPath, ...picked.action.relativePath.split('/')),
        );
        const title = `${picked.action.relativePath} (${checkpoint.label} ↔ Current)`;
        await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
      },
    ),

    vscode.commands.registerCommand(
      'rewind.restoreCheckpoint',
      async (arg?: Checkpoint | CheckpointTreeItem) => {
        const rootPath = getPrimaryWorkspaceRoot();
        if (!rootPath || !vscode.workspace.isTrusted) return;
        const checkpoint = await resolveCheckpointArg(arg);
        if (!checkpoint) return;

        const dbResources = checkpoint.resources.filter(
          (r) => r.resourceType !== 'filesystem' && r.databaseSnapshot,
        );
        let includeFilesystem = true;
        let selectedResourceIds: string[] | undefined;

        if (dbResources.length > 0) {
          const scopePick = await vscode.window.showQuickPick(
            [
              {
                label: 'Filesystem and Databases',
                description: `Restore workspace files + ${dbResources.length} SQLite database(s)`,
                includeFs: true,
                resIds: undefined as string[] | undefined,
              },
              {
                label: 'Filesystem Only',
                description: 'Restore eligible workspace files only',
                includeFs: true,
                resIds: [] as string[],
              },
              {
                label: 'Databases Only',
                description: `Restore ${dbResources.length} SQLite database(s) only`,
                includeFs: false,
                resIds: undefined as string[] | undefined,
              },
            ],
            { placeHolder: `Select resources to restore from "${checkpoint.label}"` },
          );
          if (!scopePick) return;
          includeFilesystem = scopePick.includeFs;
          selectedResourceIds = scopePick.resIds;
        }

        const plan = await engine.previewRestore(rootPath, checkpoint.id, {
          includeFilesystem,
          selectedResourceIds,
        });
        await confirmAndApplyRestore(rootPath, checkpoint, plan);
      },
    ),

    vscode.commands.registerCommand(
      'rewind.restoreSelectedFiles',
      async (arg?: Checkpoint | CheckpointTreeItem) => {
        const rootPath = getPrimaryWorkspaceRoot();
        if (!rootPath || !vscode.workspace.isTrusted) return;
        const checkpoint = await resolveCheckpointArg(arg);
        if (!checkpoint) return;

        const fullPlan = await engine.previewRestore(rootPath, checkpoint.id);
        const changedFiles = fullPlan.actions.filter((a) => a.type !== 'skip');
        const dbActions = (fullPlan.databaseActions ?? []).filter((d) => d.type === 'restore');

        if (changedFiles.length === 0 && dbActions.length === 0) {
          void vscode.window.showInformationMessage('No file or database differences to restore.');
          return;
        }

        const items = [
          ...changedFiles.map((a) => ({
            label: a.relativePath,
            description:
              a.type === 'overwrite'
                ? 'File · Restore modified'
                : a.type === 'create'
                  ? 'File · Recreate deleted'
                  : 'File · Remove added',
            kindType: 'file' as const,
            id: a.relativePath,
            picked: false,
          })),
          ...dbActions.map((d) => ({
            label: `DB: ${d.displayName}`,
            description: `SQLite · ${d.relativePath}`,
            kindType: 'db' as const,
            id: d.resourceId,
            picked: false,
          })),
        ];

        const picks = await vscode.window.showQuickPick(items, {
          canPickMany: true,
          placeHolder: `Select files and/or databases to restore from "${checkpoint.label}"`,
        });
        if (!picks || picks.length === 0) return;

        const selectedPaths = picks.filter((p) => p.kindType === 'file').map((p) => p.id);
        const selectedResourceIds = picks.filter((p) => p.kindType === 'db').map((p) => p.id);

        const selectivePlan = await engine.previewRestore(rootPath, checkpoint.id, {
          includeFilesystem: selectedPaths.length > 0,
          selectedPaths: selectedPaths.length > 0 ? selectedPaths : undefined,
          selectedResourceIds,
        });
        await confirmAndApplyRestore(rootPath, checkpoint, selectivePlan);
      },
    ),

    vscode.commands.registerCommand('rewind.reviewPendingRestoreRequests', async () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !vscode.workspace.isTrusted) return;
      const pending = await engine.listPendingRestoreRequests(rootPath);
      if (pending.length === 0) {
        void vscode.window.showInformationMessage('No pending agent restore requests.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        pending.map((r) => ({
          label: `${r.requestId} → ${r.checkpointId}`,
          description: r.reason,
          req: r,
        })),
        { placeHolder: 'Select an agent restore request to review' },
      );
      if (picked) {
        await reviewAndHandleRestoreRequest(rootPath, picked.req);
      }
    }),

    vscode.commands.registerCommand('rewind.configureGatewayKey', async () => {
      const value = await vscode.window.showInputBox({
        prompt: 'Enter your GraftCode Project Key (GC_PROJECT_KEY). Stored securely in VS Code SecretStorage.',
        placeHolder: 'gc_...',
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim().length > 0 ? null : 'GC_PROJECT_KEY cannot be empty'),
      });
      if (!value) return;

      await context.secrets.store('rewind.gateway.gcProjectKey', value.trim());
      agentConnectionProvider.refresh();

      const snap = await gatewayManager.getStatus();
      if (snap.state === 'running') {
        const restart = await vscode.window.showInformationMessage(
          'Saved GC_PROJECT_KEY to VS Code SecretStorage. Restart GraftCode Gateway to apply?',
          'Restart Gateway',
          'Later',
        );
        if (restart === 'Restart Gateway') {
          await vscode.commands.executeCommand('rewind.restartGateway');
        }
      } else {
        const startNow = await vscode.window.showInformationMessage(
          'Saved GC_PROJECT_KEY to VS Code SecretStorage.',
          'Start Gateway',
          'Done',
        );
        if (startNow === 'Start Gateway') {
          await vscode.commands.executeCommand('rewind.startGateway');
        }
      }
    }),

    vscode.commands.registerCommand('rewind.clearGatewayKey', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Clear stored GC_PROJECT_KEY from VS Code SecretStorage?',
        { modal: true },
        'Clear Key',
        'Cancel',
      );
      if (confirm !== 'Clear Key') return;

      await context.secrets.delete('rewind.gateway.gcProjectKey');
      agentConnectionProvider.refresh();
      void vscode.window.showInformationMessage('Cleared GC_PROJECT_KEY from VS Code SecretStorage.');
    }),

    vscode.commands.registerCommand('rewind.startGateway', async () => {
      try {
        const snap = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Starting GraftCode Gateway...',
            cancellable: false,
          },
          async () => gatewayManager.start(),
        );
        agentConnectionProvider.refresh();
        if (snap.state === 'running') {
          void vscode.window.showInformationMessage(
            `GraftCode Gateway running at ${snap.mcpUrl} (${snap.discoveredTools.length} tools).`,
          );
        } else {
          void vscode.window.showWarningMessage(
            `Gateway state: ${snap.state}${snap.lastError ? ` — ${snap.lastError}` : ''}`,
          );
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('GC_PROJECT_KEY')) {
          const action = await vscode.window.showErrorMessage(
            `Failed to start GraftCode Gateway: ${msg}`,
            'Configure Project Key',
          );
          if (action === 'Configure Project Key') {
            await vscode.commands.executeCommand('rewind.configureGatewayKey');
          }
        } else {
          void vscode.window.showErrorMessage(`Failed to start GraftCode Gateway: ${msg}`);
        }
      }
    }),

    vscode.commands.registerCommand('rewind.stopGateway', async () => {
      await gatewayManager.stop();
      agentConnectionProvider.refresh();
      void vscode.window.showInformationMessage('GraftCode Gateway stopped.');
    }),

    vscode.commands.registerCommand('rewind.restartGateway', async () => {
      try {
        const snap = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Restarting GraftCode Gateway...',
            cancellable: false,
          },
          async () => gatewayManager.restart(),
        );
        agentConnectionProvider.refresh();
        void vscode.window.showInformationMessage(
          `GraftCode Gateway restarted (${snap.state}).`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Failed to restart GraftCode Gateway: ${msg}`);
      }
    }),

    vscode.commands.registerCommand('rewind.showGatewayStatus', async () => {
      const snap = await gatewayManager.getStatus();
      outputChannel.clear();
      outputChannel.appendLine('=== Rewind GraftCode Gateway Status ===');
      outputChannel.appendLine(`State:           ${snap.state}`);
      outputChannel.appendLine(`Installed:       ${snap.installed} (${snap.binaryPath ?? 'not found'})`);
      outputChannel.appendLine(`Receiver:        ${snap.receiverFound ? 'bundled & ready' : 'missing'}`);
      outputChannel.appendLine(`Version:         ${snap.version ?? 'unknown'}`);
      outputChannel.appendLine(`GC_PROJECT_KEY:  ${snap.hasProjectKey ? `present (${snap.projectKeySource})` : 'missing'}`);
      outputChannel.appendLine(`MCP Endpoint:    ${snap.mcpUrl}`);
      outputChannel.appendLine(`Vision URL:      ${snap.visionUrl}`);
      outputChannel.appendLine(
        `Firewall Rule:   ${snap.firewallRulePresent ? 'Active & Verified' : `Not verified (${snap.firewallRuleDetail ?? 'missing'})`}`,
      );
      outputChannel.appendLine(`DB MCP Enabled:  ${snap.dbMcpEnabled}`);
      outputChannel.appendLine(`Tools (${snap.discoveredTools.length}):     ${snap.discoveredTools.join(', ') || 'none'}`);
      if (snap.lastError) {
        outputChannel.appendLine(`Last Error:      ${snap.lastError}`);
      }
      outputChannel.show(true);
    }),

    vscode.commands.registerCommand('rewind.openGraftcodeVision', async () => {
      const snap = await gatewayManager.getStatus();
      await vscode.env.openExternal(vscode.Uri.parse(snap.visionUrl));
    }),

    vscode.commands.registerCommand('rewind.copyMcpConfig', async () => {
      const snap = await gatewayManager.getStatus();
      const configJson = JSON.stringify(
        { mcpServers: { rewind: { type: 'http', url: snap.mcpUrl } } },
        null,
        2,
      );
      await vscode.env.clipboard.writeText(configJson);
      void vscode.window.showInformationMessage(`Copied Rewind MCP config (${snap.mcpUrl}) to clipboard.`);
    }),

    vscode.commands.registerCommand('rewind.connectAiAgent', async () => {
      const snap = await gatewayManager.getStatus();
      const rootPath = getPrimaryWorkspaceRoot();
      const ws = rootPath ? await engine.getWorkspace(rootPath) : null;
      await runConnectAiAgentFlow(snap.mcpUrl, rootPath, ws?.id);
    }),

    vscode.commands.registerCommand('rewind.copyAgentInstructions', async () => {
      const instructions = [
        '# Rewind AI Agent Safety Instructions',
        '- Call getWorkspaceStatus(workspaceId) before risky edits.',
        '- Call createCheckpoint(workspaceId, label, "minor") before significant changes.',
        '- Call requestDeepCheckpoint(workspaceId, label, reason) before database migrations.',
        '- Never treat partial checkpoints as complete recovery guarantees.',
        '- Call previewRestore before requestRestore; respect human approval in VS Code.',
        '- Never request or expose .env secrets, GC_PROJECT_KEY, or database credentials.',
      ].join('\n');

      const rootPath = getPrimaryWorkspaceRoot();
      const choice = await vscode.window.showQuickPick(
        [
          { label: 'Copy to Clipboard', value: 'copy' },
          ...(rootPath ? [{ label: 'Append to AGENTS.md (with approval)', value: 'append' }] : []),
        ],
        { placeHolder: 'How would you like to use Rewind Agent Safety Instructions?' },
      );
      if (!choice) return;

      if (choice.value === 'copy') {
        await vscode.env.clipboard.writeText(instructions);
        void vscode.window.showInformationMessage('Copied Agent Safety Instructions to clipboard.');
      } else if (choice.value === 'append' && rootPath) {
        const agentsPath = path.join(rootPath, 'AGENTS.md');
        const confirm = await vscode.window.showInformationMessage(
          `Append Rewind safety instructions to ${agentsPath}?`,
          { modal: true, detail: 'Existing instructions in AGENTS.md will be preserved.' },
          'Append Instructions',
          'Cancel',
        );
        if (confirm !== 'Append Instructions') return;
        const existing = await fsPromises.readFile(agentsPath, 'utf8').catch(() => '');
        const separator = existing && !existing.endsWith('\n') ? '\n\n' : existing ? '\n' : '';
        await fsPromises.writeFile(agentsPath, `${existing}${separator}${instructions}\n`, 'utf8');
        void vscode.window.showInformationMessage('Appended Rewind Agent Safety Instructions to AGENTS.md.');
      }
    }),

    vscode.commands.registerCommand('rewind.switchDatabaseConnection', async () => {
      const rootPath = getPrimaryWorkspaceRoot();
      if (!rootPath || !vscode.workspace.isTrusted) return;

      const envFile = await vscode.window.showQuickPick(['.env.local', '.env', '.env.development'], {
        placeHolder: 'Select target env file inside workspace',
      });
      if (!envFile) return;

      const keyName = await vscode.window.showInputBox({
        prompt: 'Environment variable key to update',
        value: 'DATABASE_URL',
        validateInput: (v) => (/^[A-Z0-9_]+$/.test(v) ? null : 'Use uppercase letters, digits, and _'),
      });
      if (!keyName) return;

      const newValue = await vscode.window.showInputBox({
        prompt: `Enter new connection string for ${keyName} (value will NOT be logged)`,
        password: true,
      });
      if (!newValue) return;

      const preview = await previewEnvKeySwitch(rootPath, envFile, keyName);
      const confirm = await vscode.window.showWarningMessage(
        `Update ${keyName} in ${envFile}?`,
        {
          modal: true,
          detail:
            `File: ${envFile} (${preview.fileExists ? 'existing file' : 'new file'})\n` +
            `Key: ${keyName} (${preview.keyExists ? 'will overwrite existing key' : 'will append key'})\n` +
            `Unrelated environment variables and formatting will be preserved.`,
        },
        'Update Key',
        'Cancel',
      );
      if (confirm !== 'Update Key') return;

      const { previousValue } = await applyEnvKeySwitch(rootPath, preview, newValue.trim(), {
        approved: true,
      });
      if (previousValue) {
        const ws = await engine.getWorkspace(rootPath);
        if (ws) {
          await credentialProvider.setSecret(`rewind.envbackup.${ws.id}.${envFile}.${keyName}`, previousValue);
        }
      }
      void vscode.window.showInformationMessage(
        `Updated ${keyName} in ${envFile} (previous value backed up in SecretStorage if present).`,
      );
    }),

    vscode.workspace.onDidGrantWorkspaceTrust(async () => {
      await updateState();
      await maybePromptInitialization();
    }),

    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await updateState();
      await maybePromptInitialization();
    }),

    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration('rewind')) return;
      currentConfig = readRewindConfig();
      engine.setAdditionalExclusions(currentConfig.additionalPatterns);
      scheduler.updateConfig({
        enabled: currentConfig.autoEnabled,
        quietPeriodMs: currentConfig.quietPeriodMs,
        maxDirtyIntervalMs: currentConfig.maxDirtyIntervalMs,
      });
      const gw = vscode.workspace.getConfiguration('rewind.gateway');
      gatewayManager.updateOptions({
        binaryPathSetting: gw.get<string>('binaryPath', ''),
        port: gw.get<number>('port', 18080),
        httpPort: gw.get<number>('httpPort', 18081),
        enableDbMcp: gw.get<boolean>('enableDbMcp', false),
      });
      await updateState();
    }),
  );

  await updateState();
  const rootPath = getPrimaryWorkspaceRoot();
  if (rootPath && vscode.workspace.isTrusted && (await engine.isInitialized(rootPath))) {
    await engine.syncGitMilestone(rootPath);
    await checkPendingRestoreRequests(rootPath);
    await updateState();
  }
  await maybePromptInitialization();
}

function logSkippedFiles(channel: vscode.OutputChannel, checkpoint: Checkpoint): void {
  for (const resource of checkpoint.resources) {
    for (const skipped of resource.skippedFiles) {
      channel.appendLine(
        `  [SKIPPED] ${skipped.relativePath} (${skipped.reason})${skipped.detail ? `: ${skipped.detail}` : ''}`,
      );
    }
  }
}

export function deactivate(): void {
  // Cleaned up via context.subscriptions
}
