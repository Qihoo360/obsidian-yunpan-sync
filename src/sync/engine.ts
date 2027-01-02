import { saveFailure, storageFailure } from "../storage/errors.js";
import type { Checkpoint } from "../storage/database.js";
import { Platform, TFile, TFolder, type TAbstractFile, type Vault } from "obsidian";
import { buildConflictName, explainIgnoredPath, explainFilterIgnoredPath, joinRemotePath, normalizeFilterPath, normalizeVaultPath, remoteToFilterPath, remoteToVaultPath, shouldIgnorePath, mayIncludeDescendant, WindowsPathError, compilePathFilter, validateWindowsPathSegment,
  type PathFilterOptions } from "../domain/paths.js";
import { planThreeWay, snapshotsEqual, type SyncSnapshot } from "../domain/planner.js";
import { CloudIdentityUnavailableError, isCloudIdentityUnavailable, OpenApiError, type OpenApiMethod } from "../net/openapi-client.js";
import type { ConflictStrategy, PluginSettings, SyncStrategy } from "../settings.js";
import { SyncDatabase, type RemoteNode, type SyncTask, type ConflictMetadata } from "../storage/database.js";
import type { UploadMachine } from "../transfer/upload.js";
import type { DownloadMachine } from "../transfer/download.js";
import { cloudFileHashes, hashSource } from "../transfer/hashes.js";
import { memorySource, openDesktopSource, openDesktopSink, removeEmptyLocalDirectory } from "../transfer/file-io.js";
import { readLocal } from "../transfer/local-change.js";
import { WorkScheduler, cooperativeSort, type SyncDiagnostics } from "./work-scheduler.js";
import { StaleTaskError, TaskRunner } from "./task-runner.js";
import { DEFAULT_REMOTE_PAGE_SIZE, RemoteIndexer, directorySnapshotScope } from "./remote-indexer.js";
import { MobileScanCache, MobileTransferBudget } from "./mobile-io.js";
import { RemoteVerification } from "./remote-verification.js";
import { authorizedSelection, permitsTask, requiresExplicitReview, retrySelection, type PlannedChange } from "./task-policy.js";
import { TransferProgressTracker, type FileTransferProgress } from "./progress.js";
import { syncCompletionMessage } from "./outcome.js";
import { assertSyncQuota, preflightUploads, syncRestrictionError, type SyncQuota, type SyncRestriction } from "./quota.js";
import { normalizeAccountProfile } from "../account/profile.js";
import { fileSizeExclusion, ProtectedPaths, TaskSkippedError, type SkippedFile, type SkippedFileSource } from "./file-policy.js";
import { DownloadCache } from "../transfer/download-cache.js";
import type { TaskRunnerOptions } from "./task-runner.js";
import { formatDisplayPath } from "../ui/path-display.js";
import { mayStoreMergeBase, mergeText } from "../domain/text-merge.js";

interface Api { call<T>(method: OpenApiMethod, input: Record<string, string | number | boolean | null | undefined>): Promise<T> }
export interface EngineStatus { phase: string; message: string; queued: number; failed: number; completed?: number;
  operationTotal?: number; operationCompleted?: number;
  conflicts?: number; lastSuccess?: number; lastError?: string; failedTasks?: SyncTask[]; fileFailures?: SyncFileFailure[];
  warnings?: string[]; restriction?: SyncRestriction; diagnostics?: SyncDiagnostics; skippedFiles?: SkippedFile[]; pendingFiles?: SkippedFile[] }
export interface SyncFileFailure { id?: string; source?: "local" | "remote"; nid?: string; path: string; error: Error & { characters?: readonly string[] } }
export type IncompatibleFileChoice = "skip" | "ignore";
export type ConfirmIncompatibleFiles = (files: readonly SkippedFile[], signal: AbortSignal) =>
  Promise<ReadonlyMap<string, IncompatibleFileChoice> | undefined>;
export type ConfirmSyncTasks = (tasks: readonly SyncTask[]) => Promise<ReadonlySet<string> | undefined>;

export interface SyncRunOptions {
  retryTaskId?: string;
  syncStrategy: SyncStrategy;
  conflictStrategy: ConflictStrategy;
}

export class SyncCancelledError extends Error {
  constructor(message = "同步已停止") {
    super(message);
    this.name = "SyncCancelledError";
  }
}

function remoteSnapshot(node: RemoteNode): SyncSnapshot {
  return { nid: node.nid, hash: node.hash, size: node.size, mtime: node.mtime,
    kind: node.isDir ? "directory" : "file", version: node.version };
}

function bytesBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.length === bytes.buffer.byteLength) return bytes.buffer;
  const copy = new Uint8Array(bytes.length); copy.set(bytes); return copy.buffer;
}

function mtimeMilliseconds(mtime?: number): number | undefined {
  return mtime === undefined || mtime >= 1_000_000_000_000 ? mtime : mtime * 1000;
}

interface PathSnapshot { path: string; snapshot: SyncSnapshot; sourcePath?: string; derivedFrom?: string }
interface LocalDiskEntry { path: string; kind: "file" | "directory" }

/**
 * Temporary file next to `path` whose own name stays short (≈54 bytes) no matter how long the
 * original name is, so a 200+ byte filename never pushes the temp name past the 255-byte limit.
 * Matches TEMP_FILE_PATTERNS, so the scanner keeps ignoring it.
 */
function temporarySiblingPath(path: string, suffix: "part" | "rename"): string {
  const slash = path.lastIndexOf("/");
  return `${slash < 0 ? "" : path.slice(0, slash + 1)}.yunpan-sync-${crypto.randomUUID()}.${suffix}`;
}
function pathKey(path: string): string { return path.normalize("NFC").toLocaleLowerCase("en-US"); }
function validateTaskPath(path: string): void {
  if (!path || normalizeVaultPath(path) !== path) throw new Error("旧任务路径需要重新检测");
}

interface LocalRenamePayload {
  destination: string;
  local?: SyncSnapshot;
  remote?: SyncSnapshot;
  base?: SyncSnapshot;
  conflict?: boolean;
  basePath?: string;
  conflictPath?: string;
  conflictMetadata?: ConflictMetadata;
}

interface RemoteRenamePayload { destination: string; base?: SyncSnapshot; intermediatePath?: string }

export function isAlreadyDeletedRemoteError(error: unknown): boolean {
  if (error instanceof OpenApiError && error.errno === 3008) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /源文件不存在|source\s+(?:file\s+)?does\s+not\s+exist|source\s+not\s+found/i.test(message);
}

function isAlreadyExistingRemoteNodeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already\s+exists|same\s+name|node\s+exists|已存在|重复|同名/i.test(message);
}

function parentVaultPath(path: string): string {
  const normalized = normalizeVaultPath(path);
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "" : normalized.slice(0, slash);
}

export class SyncEngine {
  private running = false;
  private lastSuccess?: number;
  private lastError?: string;
  private readonly transfers = new TransferProgressTracker();
  private fileFailures: SyncFileFailure[] = [];
  private incompatibleChoices = new Map<string, IncompatibleFileChoice>();
  private incompatiblePrompted = false;
  private skippedIncompatibleRemote = new Map<string, { path: string; nid: string; reason: string; size?: number }>();
  private pendingValidationFailures: SyncFileFailure[] = [];
  private cancelled = false;
  private stopReason = "同步已停止";
  private idleWaiters: Array<() => void> = [];
  private completed = 0;
  private operationTotal = 0;
  private operationCompleted = 0;
  private warnings: string[] = [];
  private localRenameScopes: Array<{ source: string; destination: string; expires: number }> = [];
  /** Canonical paths reported by the adapter for this run. Android can expose stale TFiles after a case-only rename. */
  private localPathAliases = new Map<string, string>();
  private staleLocalCache = new Set<string>();
  private restriction?: SyncRestriction;
  private readonly discardAfterPreflight = new Set<string>();
  private planTaskIndex = new Map<string, SyncTask>();
  private conflictPaths = new Set<string>();
  private work = new WorkScheduler(() => this.throwIfCancelled());
  private compiledFilter?: PathFilterOptions;
  private progressTimer?: number;
  private lastProgressReport = 0;
  private lastTransferReport = 0;
  private diagnostic?: SyncDiagnostics;
  private stage = "";
  private stageMessage = "";
  private stageStarted = 0;
  private protectedPaths = new ProtectedPaths();
  private protectedNids = new Set<string>();
  private refreshForRetry = false;
  private reconcileBeforeSync = false;
  private readonly checkpoint: Checkpoint;
  private runSettings?: PluginSettings;
  private cancellation?: AbortController;
  private readonly mobileScan = new MobileScanCache();
  private remoteVerification?: RemoteVerification;
  private readonly replacingLocalTrees = new Map<string, Map<string, SyncSnapshot>>();
  private readonly approvedMerges = new Map<string, string>();
  private reserveMerge?: (id: string, growth: number) => void;
  private readonly declinedPaths = new Map<string, SkippedFile>();
  private readonly unstablePaths = new Set<string>();
  private cloudIdentityUnavailable?: CloudIdentityUnavailableError;

  constructor(
    private readonly vault: Vault,
    private readonly database: SyncDatabase,
    private readonly api: Api,
    private readonly uploader: UploadMachine,
    private readonly downloader: DownloadMachine,
    private readonly settings: () => PluginSettings,
    private readonly accountKey: string,
    private readonly report: (status: EngineStatus) => void,
    checkpoint: Checkpoint = async () => undefined,
    private readonly reportTransfers: (transfers: FileTransferProgress[]) => void = () => undefined,
    private readonly loadQuota?: () => Promise<SyncQuota>,
    private readonly retryOptions: Pick<TaskRunnerOptions, "maxAttempts" | "retryDelay"> = {},
  ) {
    this.lastSuccess = database.getLastSuccessfulSync();
    this.checkpoint = async mode => {
      try { await checkpoint(mode); }
      catch (error) { throw saveFailure(error); }
    };
  }

  isRunning(): boolean { return this.running; }
  invalidateLocal(path?: string): void { this.mobileScan.invalidate(path); }
  requireReconciliation(): void { this.reconcileBeforeSync = true; this.invalidateLocal(); }
  cancel(message = "同步已停止"): void {
    this.cancelled = true;
    this.stopReason = message;
    this.cancellation?.abort();
  }
  getCancellationSignal(): AbortSignal | undefined { return this.cancellation?.signal; }
  checkContinuing(): void { if (this.running) this.throwIfCancelled(); }
  waitForIdle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }
  needsInitialConfirmation(): boolean { return !this.database.isBindingConfirmed(this.accountKey); }

  clearMembershipRestriction(): void {
    if (this.running || this.restriction?.kind !== "membership") return;
    this.restriction = undefined;
    this.lastError = undefined;
  }

  async synchronize(
    rebuild = false,
    confirmTasks?: ConfirmSyncTasks,
    confirmFiles?: ConfirmIncompatibleFiles,
    runOptions?: SyncRunOptions,
  ): Promise<boolean> {
    // A stale snapshot is a normal race with an editor. Re-run the complete
    // scan/plan/execute pass while the caller is still waiting, so automatic
    // sync does not leave the new local content until a later timer tick.
    const changes = new Map<string, { path: string; count: number }>();
    const retry = runOptions?.retryTaskId;
    const failure = retry ? this.fileFailures.find(file => file.id === retry) : undefined;
    const root = this.settings().remoteRoot;
    const target = failure ? {
      id: retry!,
      path: failure.nid && pathKey(failure.path).startsWith(pathKey(root)) ? failure.path.slice(root.length) : failure.path,
    } : retry ? this.database.listPendingTasks().find(task => task.id === retry) : undefined;
    // An expired retry link must never turn into a full sync.
    if (retry && !target) return false;
    for (let attempt = 0; ; attempt++) {
      const result = await this.synchronizePass(changes, attempt, rebuild, confirmTasks, confirmFiles, runOptions, target);
      if (result !== "replan") return result;
      rebuild = true;
    }
  }

  private async synchronizePass(
    changes: Map<string, { path: string; count: number }>,
    attempt: number,
    rebuild = false,
    confirmTasks?: ConfirmSyncTasks,
    confirmFiles?: ConfirmIncompatibleFiles,
    runOptions?: SyncRunOptions,
    retryTarget?: Pick<SyncTask, "id" | "path">,
  ): Promise<boolean | "replan"> {
    if (this.running || this.settings().paused) return false;
    this.running = true;
    this.cancellation = new AbortController();
    this.unstablePaths.clear();
    if (!attempt) this.declinedPaths.clear();
    this.approvedMerges.clear();
    this.replacingLocalTrees.clear();
    let changedPath: string | undefined;
    const onStale = (task: SyncTask): "skip" | "replan" => {
      if (attempt >= 7) {
        this.deferMutation(task.path, "检测期间文件发生变化，本轮已达到重新检测次数上限");
        const { destination } = this.payload(task);
        if (destination) this.protectedPaths.protect(destination);
        return "skip";
      }
      changedPath = task.path;
      const key = pathKey(task.path);
      changes.set(key, { path: task.path, count: (changes.get(key)?.count ?? 0) + 1 });
      return "replan";
    };
    const replan = () => {
      // Keep queued tasks and their resume data until the planner has checked
      // the new state. An interrupted pass is not a successful sync.
      this.refreshForRetry = true;
      this.emit("compare", `文件在同步过程中发生变化，正在重新检测：${changedPath}`);
      return "replan" as const;
    };
    this.cloudIdentityUnavailable = undefined;
    this.pendingValidationFailures = [...this.fileFailures];
    const configuredSettings = this.settings();
    this.runSettings = {
      ...configuredSettings,
      ...(runOptions ?? {}),
      filterRules: configuredSettings.filterRules.map(rule => ({ ...rule })),
    };
    this.protectedPaths = new ProtectedPaths();
    this.protectedNids.clear();
    this.skippedIncompatibleRemote.clear();
    this.incompatibleChoices.clear();
    this.incompatiblePrompted = false;
    if (!attempt) this.completed = 0;
    this.operationTotal = this.completed;
    this.operationCompleted = this.completed;
    this.compiledFilter = undefined;
    this.work = new WorkScheduler(() => this.throwIfCancelled());
    this.diagnostic = { startedAt: Date.now(), durationMs: 0, stages: {}, remoteNodes: 0,
      matchedNodes: 0, localFiles: 0, localBytes: 0, longestBatchMs: 0 };
    this.stage = "";
    this.stageStarted = performance.now();
    this.cancelled = false;
    this.stopReason = "同步已停止";
    this.lastError = undefined;
    this.warnings = [];
    this.restriction = undefined;
    this.discardAfterPreflight.clear();
    this.localPathAliases.clear();
    this.staleLocalCache.clear();
    this.transfers.reset();
    this.publishTransfers();
    let storageFailed = false;
    let completion: string | undefined;

    try {
      this.throwIfCancelled();
      // Recovery may have retained the binding and baselines but lost the
      // disposable index. Rebuild it without discarding that binding's history.
      this.reconcileBeforeSync ||= this.database.needsReconciliation();
      if (!this.database.getCursor(this.accountKey) && this.database.hasBases() &&
        !(this.reconcileBeforeSync && this.database.isBindingConfirmed(this.accountKey))) {
        this.database.resetSyncState();
      }
      this.emit("account", "正在检查会员状态与云盘容量");
      const quota = await this.work.waitFor(() => this.currentQuota());
      assertSyncQuota(quota, []);
      this.throwIfCancelled();
      rebuild ||= this.refreshForRetry;
      if (rebuild || this.reconcileBeforeSync) this.invalidateLocal();
      if (!rebuild) await this.bindKnownRenameIdentities();
      this.emit("remote-index", "正在检查云端文件变化…");
      const indexer = new RemoteIndexer(this.api, this.database, this.accountKey, DEFAULT_REMOTE_PAGE_SIZE, {
        check: () => this.throwIfCancelled(), work: this.work, remoteRoot: this.runSettings.remoteRoot,
        progress: (stage, count) => {
          if (this.diagnostic) this.diagnostic.remoteNodes = count;
          this.progress(stage, `正在获取云端文件信息…${count > 0 ? `（已读取 ${count.toLocaleString("en-US")} 项）` : ""}`);
        },
      });
      this.remoteVerification = new RemoteVerification(indexer, this.database, this.runSettings.remoteRoot);
      if (rebuild || this.reconcileBeforeSync) {
        await indexer.rebuild();
      } else await indexer.update();
      this.throwIfCancelled();
      this.refreshForRetry = false;
      this.fileFailures = [];
      this.skippedIncompatibleRemote.clear();
      this.protectedPaths = new ProtectedPaths();
      this.protectedNids.clear();
      const held = new Set(this.database.pendingReview());
      if (!confirmTasks) {
        for (const path of held) this.skipPath(path, "上次未确认此操作，请手动同步并确认");
      }
      for (const { path, count } of changes.values()) if (count >= 2) this.protectUnstable(path);
      for (const failure of indexer.failures) this.recordFileFailure(failure.path, failure.error, "远端目录暂不可同步", failure.nid);
      if (indexer.failures.length) {
        const blocked = new Set(indexer.failures.map(failure => failure.nid));
        for await (const batch of this.database.baseBatches()) for (const [path, snapshot] of batch) {
          // Uploads may be newer than the cached index. Protect the old name by
          // baseline identity too; legacy directories without identity are ambiguous.
          if (snapshot.kind === "directory" && (!snapshot.nid || blocked.has(snapshot.nid))) {
            this.protectedPaths.add(path, "对应云端目录无法读取，已保留本地目录与同步基线", "both");
          }
        }
      }
      const allowedIds: string[] = [];
      const structural = new TaskRunner(this.database, {
        "local-rename": (task) => this.executeChecked(task, () => this.renameLocal(task)),
        rename: (task) => this.executeChecked(task, () => this.renameRemote(task)),
        move: (task) => this.executeChecked(task, () => this.moveRemote(task)),
      }, { ...this.retryOptions, kinds: ["local-rename", "rename", "move"], taskIds: allowedIds, waitForRetries: true,
        onRetryWait: () => this.emit("retry-wait", "正在等待结构任务重试"),
        checkpoint: this.checkpoint, shouldCancel: () => this.cancelled,
        onTaskSettled: (task, outcome) => this.reportTaskSettled(task, outcome),
        onStale,
        onCloudUnavailable: (_task, error) => { this.cloudIdentityUnavailable = error; } });
      this.emit("compare", "正在检查需要同步的文件…");
      const beforePlan = this.database.listPendingTasks();
      const prior = new Set(beforePlan.map(task => task.id));
      const commitBaselines = await this.planTasks(indexer, confirmTasks && !retryTarget ? held : undefined);
      if (this.reconcileBeforeSync && !indexer.failures.length && !this.fileFailures.length && !this.unstablePaths.size) {
        this.database.clearReconciliation();
        this.reconcileBeforeSync = false;
      }
      await this.confirmIncompatibleFiles(confirmFiles);
      this.pendingValidationFailures = [];
      const pending = this.pendingPlanTasks();
      const initialConfirmation = this.needsInitialConfirmation();
      const planned = retryTarget && !initialConfirmation ? retrySelection(pending, retryTarget) : pending;
      let selectedTasks = planned;
      if (confirmTasks && (planned.length > 0 || initialConfirmation)) {
        const selected = await confirmTasks(planned);
        this.throwIfCancelled();
        const accepted = selected ? authorizedSelection(planned, selected) : new Set<string>();
        selectedTasks = planned.filter(task => accepted.has(task.id));
        this.database.transaction(() => {
          for (const task of planned) {
            const approved = accepted.has(task.id);
            const key = pathKey(task.path);
            if (!approved) {
              const change = task.payload as PlannedChange;
              // Generated conflict copies have no independent lifetime. Hold
              // the original path instead of a new timestamped name each run.
              if (!change.derivedFrom && requiresExplicitReview(task)) this.database.setReviewRequired(task.path, true);
              if (selected && !change.derivedFrom) this.declinedPaths.set(key, { path: task.path, source: "both", reason: "本次未勾选此操作或其关联任务" });
            } else this.declinedPaths.delete(key);
          }
        });
        if (!selected || (planned.length && !selected.size)) throw new SyncCancelledError();
      }
      if (initialConfirmation && !confirmTasks && planned.length > 0) throw new Error("首次同步需要用户确认");
      selectedTasks = await this.checkQuota(quota, selectedTasks);
      const changed = await this.remoteVerification.changedMissingPaths(selectedTasks, this.database.getCursor(this.accountKey)?.gsp);
      if (changed.length) {
        for (const path of changed) this.deferMutation(path, "云端路径在检测后发生变化");
        selectedTasks = selectedTasks.filter(task => !this.taskProtected(task));
      }
      selectedTasks = await this.validateLocalDeletions(selectedTasks);
      for (const task of selectedTasks) {
        const change = task.payload as PlannedChange;
        if (task.kind === "upload" && change.derivedFrom && change.mergeTarget) this.approvedMerges.set(change.derivedFrom, task.id);
      }
      this.throwIfCancelled();
      await commitBaselines();
      this.operationTotal = this.completed + selectedTasks.length;
      this.operationCompleted = this.completed;
      for (const task of selectedTasks) allowedIds.push(task.id);
      const selectedIds = new Set(allowedIds);
      const plannedIds = new Set(planned.map(task => task.id));
      const remove = new Set(this.discardAfterPreflight);
      for (const task of pending) {
        if (selectedIds.has(task.id)) continue;
        // A narrowed retry must leave unrelated failures and resumable IDs
        // untouched. Brand new, unselected plans can be regenerated later.
        if (prior.has(task.id) && (!plannedIds.has(task.id) || task.state !== "queued" ||
          this.database.downloadState(task.id) || this.database.getTransferSession(task.id))) continue;
        remove.add(task.id);
      }
      if (retryTarget && !initialConfirmation) {
        // A temporary one-way policy can discard intents from the other
        // direction. Only retire obsolete plans that belong to this retry.
        const retryIds = new Set(retrySelection(beforePlan, retryTarget).map(task => task.id));
        for (const id of prior) if (!retryIds.has(id) && !plannedIds.has(id)) remove.delete(id);
      }
      this.database.removeTasks([...remove]);
      this.discardAfterPreflight.clear();
      // Explicit automatic repair revalidates retained failures through the same plan and quota checks.
      // Keep task IDs/payloads (including a partially completed move) instead of deleting the history.
      if (rebuild && attempt === 0) for (const task of selectedTasks) this.database.retryTask(task.id);
      if (selectedTasks.length) await this.checkpoint();
      if (this.needsInitialConfirmation()) {
        this.database.confirmBinding(this.accountKey);
        await this.checkpoint();
      }
      await structural.drain();
      this.throwIfCancelled();
      if (changedPath) return replan();
      const blockedStructure = this.database.listPendingTasks().filter(task => selectedIds.has(task.id) && ["local-rename", "rename", "move"].includes(task.kind));
      if (blockedStructure.length) throw new Error(blockedStructure.find(task => task.lastError)?.lastError ?? `${blockedStructure.length} sync tasks failed`);
      this.completed += await this.ensureRemoteRoot();
      await this.queueTransferProgress(selectedIds);
      this.emit("transfer", "正在执行同步任务");
      // Local directories, deletions and directory conflicts are structural work.
      const localStructure = selectedTasks.filter(task => task.kind === "download" &&
        (this.payload(task).remote?.kind === "directory" || this.payload(task).remoteDeleted ||
          (this.payload(task).conflict && this.payload(task).local?.kind === "directory"))).map(task => task.id);
      await new TaskRunner(this.database, {
        download: task => this.executeChecked(task, () => this.download(task)),
      }, { ...this.retryOptions, kinds: ["download"], taskIds: localStructure, dependencies: true, waitForRetries: true,
        onRetryWait: () => this.emit("retry-wait", "正在等待目录任务重试"),
        checkpoint: this.checkpoint, shouldCancel: () => this.cancelled,
        onTaskSettled: (task, outcome) => this.reportTaskSettled(task, outcome),
        onStale,
        onCloudUnavailable: (_task, error) => { this.cloudIdentityUnavailable = error; } }).drain();
      this.throwIfCancelled();
      if (changedPath) return replan();
      const preparation = new TaskRunner(this.database, {
        mkdir: (task) => this.executeChecked(task, () => this.createRemoteDirectory(task)),
        recycle: (task) => this.executeChecked(task, () => this.recycleRemote(task)),
      }, { ...this.retryOptions, kinds: ["mkdir", "recycle"], taskIds: allowedIds, dependencies: true, waitForRetries: true,
        onRetryWait: () => this.emit("retry-wait", "请求暂未成功，正在等待自动重试"),
        checkpoint: this.checkpoint, shouldCancel: () => this.cancelled,
        onTaskSettled: (task, outcome) => this.reportTaskSettled(task, outcome),
        onStale,
        onCloudUnavailable: (_task, error) => { this.cloudIdentityUnavailable = error; } });
      await preparation.drain();
      this.throwIfCancelled();
      if (changedPath) return replan();
      const budget = Platform.isMobileApp ? new MobileTransferBudget() : undefined;
      const transfer = (task: SyncTask, execute: () => Promise<void>) => {
        const payload = this.payload(task);
        const size = task.kind === "upload" ? payload.local?.size ?? Infinity
          : Math.max(payload.remote?.size ?? Infinity, payload.local?.size ?? 0);
        return budget ? budget.run(size, () => this.executeChecked(task, execute)) : this.executeChecked(task, execute);
      };
      const runner = new TaskRunner(this.database, {
        upload: (task) => transfer(task, () => this.upload(task)),
        download: (task, checkpoint) => transfer(task, () => this.download(task, checkpoint)),
      }, { ...this.retryOptions, kinds: ["upload", "download"], taskIds: allowedIds, dependencies: true, waitForRetries: true,
        onRetryWait: () => this.emit("retry-wait", "正在等待重试，其他文件将继续同步"),
        concurrency: 5, checkpoint: this.checkpoint, signal: this.cancellation.signal,
        batchDownload: task => {
          const payload = this.payload(task);
          return selectedTasks.length >= 5 && payload.remote?.kind === "file" &&
            !payload.conflict && !payload.remoteDeleted && !payload.derivedFrom;
        },
        onTaskSettled: (task, outcome) => this.reportTaskSettled(task, outcome),
        onStale,
        onCloudUnavailable: (_task, error) => { this.cloudIdentityUnavailable = error; } });
      await runner.drain();
      this.throwIfCancelled();
      if (changedPath) return replan();
      this.database.failBlockedTasks(allowedIds);
      for (const task of this.database.listFailedTasks()) if (task.state === "failed") this.transfers.fail(task.id, task.lastError ?? "同步失败");
      runner.assertSettled(selectedIds);
      if (confirmTasks && held.size) this.database.transaction(() => {
        for (const task of selectedTasks) {
          if (held.has(pathKey(task.path)) && !this.protectedPaths.has(task.path, true)) {
            this.database.setReviewRequired(task.path, false);
          }
        }
      });
      this.operationTotal = this.operationCompleted;
      if (this.fileFailures.length > 0) {
        this.lastError = `${this.fileFailureCount()} sync files failed`;
        this.emit("error", this.lastError);
        return false;
      }
      const omitted = this.visibleSkippedFiles();
      const excluded = omitted.filter(file => file.excludedByRule).length;
      completion = syncCompletionMessage(this.completed, omitted.length - excluded, excluded);
      return true;
    } catch (error) {
      const failure = storageFailure(error);
      if (failure) {
        storageFailed = true;
        this.requireReconciliation();
        throw failure;
      }
      this.fileFailures = this.visibleFileFailures();
      this.pendingValidationFailures = [];
      if (this.cancelled) error = new SyncCancelledError(this.stopReason);
      if (error instanceof SyncCancelledError) {
        // A task-selection dismissal is also a user cancellation even though
        // it happens before the engine's explicit cancel() method is called.
        // Keep the run summary from being reported as a completed result.
        this.cancelled = true;
        this.emit("paused", error.message);
        
        return false;
      }
      if (isCloudIdentityUnavailable(error) || this.cloudIdentityUnavailable) {
        const unavailable = this.cloudIdentityUnavailable ?? (error instanceof CloudIdentityUnavailableError
          ? error : new CloudIdentityUnavailableError(error instanceof OpenApiError ? error.traceId : undefined));
        this.lastError = "云端暂时不可用，等待重试";
        this.emit("paused", this.lastError, unavailable.traceId);
        throw unavailable;
      }
      const restriction = syncRestrictionError(error);
      this.restriction = restriction;
      const message = restriction?.message ?? (error instanceof Error ? error.message : String(error));
      const traceId = error instanceof OpenApiError ? error.traceId : undefined;
      const failedTasks = this.database.listFailedTasks();
      this.lastError = !restriction && this.failureCount(failedTasks) > 0
        ? `${this.failureCount(failedTasks)} sync files failed`
        : traceId ? `${message} (trace_id: ${traceId})` : message;
      this.emit("error", this.lastError, traceId);
      
      throw restriction ?? error;
    } finally {
      try {
        // A database error must not be masked by cleanup queries or a second save.
        if (!storageFailed) await this.finishPass(completion);
      } catch (error) {
        if (storageFailure(error)) this.requireReconciliation();
        throw error;
      } finally {
        this.running = false;
        this.cancellation = undefined;
        this.runSettings = undefined;
        this.remoteVerification = undefined;
        this.reserveMerge = undefined;
        this.replacingLocalTrees.clear();
        for (const resolve of this.idleWaiters.splice(0)) resolve();
      }
    }
  }

  private async finishPass(completion?: string): Promise<void> {
    const pendingIds = new Set(this.database.listPendingTasks().map(task => task.id));
    for (const state of this.database.downloadStates()) {
      if (!pendingIds.has(state.taskId)) await new DownloadCache(this.vault.adapter, this.database,
        state.binding, state.taskId, this.checkpoint).clear();
    }
    const pendingTransferIds = new Set(this.database.listTransferTasks().map(task => task.id));
    for (const transfer of this.transfers.snapshot()) {
      if (transfer.state !== "completed" && !pendingTransferIds.has(transfer.id)) this.transfers.remove(transfer.id);
    }
    this.publishTransfers(true);
    this.finishStage();
    if (this.diagnostic) {
      this.diagnostic.durationMs = Date.now() - this.diagnostic.startedAt;
      this.diagnostic.longestBatchMs = this.work.longestBatchMs;
    }
    const success = completion ? Date.now() : undefined;
    if (this.diagnostic && success !== undefined && !this.completed && Platform.isMobileApp) {
      this.database.recordScanSummary({ at: success, diagnostics: this.diagnostic });
    } else {
      if (this.diagnostic) this.database.saveDiagnostics(this.diagnostic);
      if (success !== undefined) this.database.setLastSuccessfulSync(success);
    }
    try { await this.checkpoint(); }
    catch (error) {
      if (success !== undefined && storageFailure(error)?.kind !== "corrupt") {
        this.database.setLastSuccessfulSync(this.lastSuccess);
      }
      throw error;
    }
    if (completion) {
      this.lastSuccess = success;
      this.emit("idle", completion);
    }
  }

  private async confirmIncompatibleFiles(_confirm?: ConfirmIncompatibleFiles): Promise<void> {
    if (!this.skippedIncompatibleRemote.size) return;
    const files: SkippedFile[] = [...this.skippedIncompatibleRemote.values()].map(file => ({ ...file, source: "remote", canIgnore: true }));
    this.incompatiblePrompted = true;
    // An incompatible remote path must not block unrelated synchronization.
    // Protect it from delete/rewrite planning, mark it as skipped for this run,
    // and leave the permanent-ignore/retry actions available in the status UI.
    for (const file of files) this.incompatibleChoices.set(pathKey(file.path), "skip");
    this.emit("skip", `已自动跳过 ${files.length} 个无法下载的云端文件，其他文件继续同步`);
  }

  private async currentQuota(): Promise<SyncQuota> {
    if (this.loadQuota) return this.loadQuota();
    return normalizeAccountProfile(await this.api.call<Record<string, unknown>>("User.getUserDetail", {}), this.settings().ownerQid);
  }

  private pendingPlanTasks(): SyncTask[] {
    const tasks = this.database.listPendingTasks();
    if (this.discardAfterPreflight.size) {
      const children = new Map<string, string[]>();
      for (const task of tasks) {
        const parent = (task.payload as { derivedFrom?: string }).derivedFrom;
        if (parent) { const group = children.get(parent) ?? []; group.push(task.id); children.set(parent, group); }
      }
      const queue = [...this.discardAfterPreflight];
      for (let index = 0; index < queue.length; index++) {
        for (const id of children.get(queue[index]!) ?? []) {
          if (!this.discardAfterPreflight.has(id)) { this.discardAfterPreflight.add(id); queue.push(id); }
        }
      }
    }
    return tasks.filter(task => !this.discardAfterPreflight.has(task.id));
  }

  private async checkQuota(quota: SyncQuota, tasks: readonly SyncTask[]): Promise<SyncTask[]> {
    const current: SyncTask[] = [];
    for (const task of tasks) {
      await this.work.step();
      const payload = task.payload as {
        sourcePath?: string;
        local?: SyncSnapshot;
        remote?: SyncSnapshot;
        conflict?: boolean;
        conflictPlanned?: boolean;
      };
      const isConflictUpload = (task.kind === "download" || task.kind === "local-rename") &&
        payload.conflict === true && !payload.conflictPlanned;
      if (task.kind !== "upload" && !isConflictUpload) {
        current.push(task);
        continue;
      }

      // Re-read the live file immediately before the quota check. This repairs
      // stale snapshots left by a rename, a conflict split, or a mobile cache
      // refresh without asking the user to delete a task.
      const sourcePath = payload.sourcePath ?? task.path;
      const stat = await this.vault.adapter.stat(sourcePath);
      if (task.kind === "upload") {
        if (stat?.type !== "file") {
          // The source disappeared after planning. Drop only this obsolete
          // upload; the next scan will create the correct delete/download
          // action if the path still needs attention.
          this.discardAfterPreflight.add(task.id);
          continue;
        }
        current.push({ ...task, payload: { ...payload, local: { ...payload.local, kind: "file", size: stat.size } } });
        continue;
      }

      if (payload.local?.kind === "directory") {
        // Directory bytes are represented by child upload tasks. Keep the
        // structural task in the plan without trying to invent a directory
        // size.
        current.push(task);
        continue;
      }
      if (stat?.type === "file") {
        current.push({ ...task, payload: { ...payload, local: { ...payload.local, kind: "file", size: stat.size } } });
      } else if (task.kind === "download") {
        // The local side was removed while planning. There is no local copy
        // left to upload, so download the remote version normally.
        current.push({ ...task, payload: { ...payload, local: undefined } });
      } else {
        // A local-rename conflict whose source disappeared is stale. Let the
        // next plan derive the current state instead of retrying a dead path.
        this.discardAfterPreflight.add(task.id);
      }
    }
    this.reserveMerge = preflightUploads(quota, current);
    return tasks.filter(task => !this.discardAfterPreflight.has(task.id));
  }

  skippedRemoteFile(path: string): { path: string; reason: string; nid: string; size?: number } | undefined {
    const normalized = path.normalize("NFC").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    return [...this.skippedIncompatibleRemote.values()].find(item => item.path.normalize("NFC").toLocaleLowerCase("en-US") === normalized.toLocaleLowerCase("en-US"));
  }

  retryFailed(): number {
    if (this.running) return 0;
    this.refreshForRetry = true;
    return this.database.retryFailedTasks() + this.fileFailures.length;
  }
  retryTask(id: string): boolean {
    if (this.running) return false;
    const scan = this.fileFailures.some(failure => failure.id === id);
    const retried = scan || this.database.retryTask(id);
    if (retried) this.refreshForRetry = true;
    return retried;
  }
  removeFailedTask(id: string): boolean {
    if (this.running) return false;
    const removed = this.database.removeFailedTask(id);
    if (!removed) return false;
    this.transfers.remove(id);
    this.publishTransfers();
    const failures = this.failureCount();
    this.lastError = failures > 0 ? `${failures} sync files failed` : undefined;
    this.emit(failures > 0 ? "error" : "idle", failures > 0 ? "部分文件同步失败" : "失败记录已清除，可重新同步");
    return true;
  }
  resumePendingRetries(): number { return this.database.makeRetryTasksRunnable(); }

  recordRename(source: string, destination: string): void {
    this.invalidateLocal(source);
    this.invalidateLocal(destination);
    const normalizedSource = normalizeVaultPath(source);
    const normalizedDestination = normalizeVaultPath(destination);
    this.localRenameScopes = this.localRenameScopes.filter(scope => scope.expires > Date.now());
    if (this.localRenameScopes.some(scope => (normalizedSource === scope.source || normalizedSource.startsWith(`${scope.source}/`)) &&
      normalizedDestination === `${scope.destination}${normalizedSource.slice(scope.source.length)}`)) return;
    const pending = this.database.listPendingTasks();
    // Folder rename notifications can arrive before or after notifications for its children.
    if (pending.some(task => (task.kind === "rename" || task.kind === "move") &&
      (task.payload as RemoteRenamePayload).base?.kind === "directory" && normalizedSource.startsWith(`${task.path}/`) &&
      normalizedDestination === `${(task.payload as RemoteRenamePayload).destination}${normalizedSource.slice(task.path.length)}`)) return;
    const filter = this.pathFilter();
    if (shouldIgnorePath(normalizedSource, filter) || shouldIgnorePath(normalizedDestination, filter) ||
      this.database.consumeSuppression(normalizedSource)) return;
    const previous = this.database.listPendingTasks().find(task =>
      (task.kind === "rename" || task.kind === "move") &&
      pathKey((task.payload as RemoteRenamePayload).destination) === pathKey(normalizedSource));
    const base = previous ? (previous.payload as RemoteRenamePayload).base ?? this.database.getBase(previous.path)
      : this.database.getBase(normalizedSource);
    this.database.transaction(() => {
      this.database.removeTasks(pending.filter(task => (task.kind === "rename" || task.kind === "move") &&
        task.path.startsWith(`${normalizedSource}/`) && (task.payload as RemoteRenamePayload).destination ===
          `${normalizedDestination}${task.path.slice(normalizedSource.length)}`).map(task => task.id));
      this.database.relocateTasks(normalizedSource, normalizedDestination);
      if (!base && !previous) return;
      const original = previous?.path ?? normalizedSource;
      const task = { id: previous?.id ?? crypto.randomUUID(),
        kind: parentVaultPath(original) === parentVaultPath(normalizedDestination) ? "rename" as const : "move" as const,
        path: original, nid: previous?.nid ?? base?.nid, payload: { destination: normalizedDestination, base } };
      if (previous) this.database.replacePendingTask(previous.id, task);
      else this.database.enqueue(task);
    });
  }

  consumeSuppression(path: string): boolean { return this.database.consumeSuppression(normalizeVaultPath(path)); }

  private async bindKnownRenameIdentities(): Promise<void> {
    const tasks = this.database.listPendingTasks().filter(task => task.kind === "rename" || task.kind === "move");
    if (!tasks.length) return;
    const remote = await this.remoteMap();
    for (const task of tasks) {
      await this.work.step();
      if (this.discardAfterPreflight.has(task.id) || this.taskProtected(task)) continue;
      if (task.kind !== "rename" && task.kind !== "move") continue;
      const payload = task.payload as RemoteRenamePayload;
      const base = payload.base ?? this.database.getBase(task.path);
      const source = remote.get(pathKey(task.path));
      const nid = task.nid ?? base?.nid ?? (base && source && snapshotsEqual(base, source.snapshot) ? source.snapshot.nid : undefined);
      if (!nid || (task.nid === nid && payload.base)) continue;
      this.database.replacePendingTask(task.id, { ...task, nid, payload: { ...payload, base } });
    }
  }

  private async reconcileLocalRenames(remote: Map<string, PathSnapshot>, base: Map<string, PathSnapshot>,
    pendingBases: Array<() => void>): Promise<void> {
    await this.bindKnownRenameIdentities();
    await this.retireCoveredRenames();
    const ordered = await cooperativeSort(this.pendingPlanTasks(),
      (left, right) => left.path.split("/").length - right.path.split("/").length, this.work);
    for (const task of ordered) {
      if (this.discardAfterPreflight.has(task.id) || this.taskProtected(task)) continue;
      if (task.kind !== "rename" && task.kind !== "move") continue;
      if (this.direction === "send-only") {
        const { destination, intermediatePath } = task.payload as RemoteRenamePayload;
        const target = remote.get(pathKey(destination));
        const source = remote.get(pathKey(task.path));
        const resumed = intermediatePath && remote.get(pathKey(intermediatePath))?.snapshot.nid === task.nid;
        if (!resumed && (!source || (task.nid && source.snapshot.nid !== task.nid) ||
          (target && target !== source) || !await this.localTreeMatchesBase(task.path, remote, base))) {
          this.skipPath(task.path, "云端已独立变更，暂不应用本地改名");
          this.skipPath(destination, "本地改名与云端变更冲突");
          this.discardAfterPreflight.add(task.id);
          continue;
        }
      }
      const resolution = await this.renameResolution(task, remote, base, pendingBases);
      if (resolution === "execute") continue;
      if (resolution && !permitsTask(this.direction, resolution)) {
        this.discardAfterPreflight.add(task.id);
        continue;
      }
      if (resolution) {
        this.database.replacePendingTask(task.id, resolution);
        if ((resolution.payload as LocalRenamePayload).local?.kind === "directory") await this.retireCoveredRenames();
      } else this.discardAfterPreflight.add(task.id);
      await this.checkpoint();
    }
  }

  /** A preserved directory owns its entire local tree, including child rename intents. */
  private async retireCoveredRenames(): Promise<void> {
    const tasks = this.pendingPlanTasks();
    const remote = await this.remoteMap();
    const remoteByNid = new Map([...remote.values()].map(entry => [entry.snapshot.nid, entry]));
    const trees: Array<{ sources: string[]; destination: string; owner?: string }> = [];
    for (const parent of tasks) {
      const payload = parent.payload as LocalRenamePayload;
      if (parent.kind === "local-rename" && payload.conflict && payload.local?.kind === "directory") {
        trees.push({ sources: [parent.path, ...(payload.conflictPath ? [payload.conflictPath] : [])],
          destination: payload.destination, owner: parent.id });
      }
    }
    // Older versions may have completed the parent while leaving failed child intents.
    for (const conflict of this.database.listUnresolvedConflicts()) {
      if (remote.get(pathKey(conflict.originalPath))?.snapshot.kind === "directory") {
        trees.push({ sources: [conflict.conflictPath], destination: conflict.originalPath });
      }
    }
    for (const tree of trees) {
      for (const child of tasks) {
        await this.work.step();
        if (child.id === tree.owner || !["rename", "move", "local-rename"].includes(child.kind)) continue;
        const childPayload = child.payload as LocalRenamePayload;
        const localPath = child.kind === "local-rename" ? child.path : childPayload.destination;
        const withinLocalTree = tree.sources.some(root => pathKey(localPath).startsWith(`${pathKey(root)}/`));
        const node = child.nid ? remoteByNid.get(child.nid) : undefined;
        if (withinLocalTree && node && pathKey(node.path).startsWith(`${pathKey(tree.destination)}/`)) {
          this.discardAfterPreflight.add(child.id);
        }
      }
    }
  }

  private async renameResolution(task: SyncTask, remote: Map<string, PathSnapshot>, bases: Map<string, PathSnapshot>,
    pendingBases: Array<() => void>): Promise<SyncTask | "execute" | undefined> {
    const payload = task.payload as RemoteRenamePayload;
    const destination = normalizeVaultPath(payload.destination);
    const source = remote.get(pathKey(task.path));
    const base = payload.base ?? this.database.getBase(task.path);
    const nid = task.nid ?? payload.base?.nid ?? base?.nid;
    // A persisted move carries identity even when its cached source path is
    // stale. Resolve by nid first; path lookup is only a legacy fallback.
    const current = nid ? [...remote.values()].find(entry => entry.snapshot.nid === nid) : source;
    if (!current && source && nid && source.snapshot.nid !== nid) {
      throw new Error(`云端原路径已被其他对象占用，不能重命名: ${task.path}`);
    }
    if (!current) {
      const warning = "旧改名任务已失效，无法确认云端对应文件，已保留两端文件并重新比较。";
      if (!this.warnings.includes(warning)) this.warnings.push(warning);
      
      return undefined;
    }
    if (!nid && (!base || !snapshotsEqual(base, current.snapshot))) {
      throw new Error(`无法确认云端原路径的对象身份，不能重命名: ${task.path}`);
    }
    const stat = await this.vault.adapter.stat(destination);
    const localKind = stat?.type === "folder" ? "directory" : stat?.type === "file" ? "file" : undefined;
    const typeConflict = (base && base.kind !== current.snapshot.kind) || (localKind && localKind !== current.snapshot.kind);
    if (!typeConflict && (current.path === task.path || current.path === payload.intermediatePath)) return "execute";
    if (!typeConflict && current.path === destination) {
      await this.relocateSnapshotTree(bases, task.path, destination);
      pendingBases.push(() => {
        this.database.moveBase(task.path, destination);
        if (base) this.database.putBase(destination, { ...base, nid: current.snapshot.nid });
      });
      return undefined;
    }
    const local = await this.scanLocal();
    const localEntry = local.get(pathKey(destination));
    if (!localEntry) throw new Error(`本地重命名目标不存在: ${destination}`);
    if (pathKey(destination) !== pathKey(current.path) && await this.destinationOccupied(local, pathKey(destination), pathKey(current.path))) {
      throw new Error(`Local rename destination already exists: ${current.path}`);
    }
    return { ...task, kind: "local-rename", path: destination, nid: current.snapshot.nid, nextRunAt: 0,
      payload: { destination: current.path, basePath: task.path, base,
        local: localEntry.snapshot, remote: current.snapshot, conflict: true } satisfies LocalRenamePayload };
  }

  private visibleSkippedFiles(): SkippedFile[] {
    const incompatible = new Set([...this.skippedIncompatibleRemote.values()].map(file => pathKey(file.path)));
    const files = this.protectedPaths.entries().filter(file =>
      !incompatible.has(pathKey(file.path)) || this.incompatibleChoices.get(pathKey(file.path)) === "skip");
    if (this.declinedPaths.size) {
      const keys = new Set(files.map(file => pathKey(file.path)));
      for (const [key, file] of this.declinedPaths) if (!keys.has(key)) files.push(file);
    }
    return files;
  }

  private emit(phase: string, message: string, traceId?: string): void {
    if (["idle", "paused", "error"].includes(phase)) this.publishTransfers(true);
    if (phase !== this.stage) { this.finishStage(); this.stage = phase; this.stageStarted = performance.now(); }
    const counts = this.database.taskCounts();
    const failedTasks = this.database.listFailedTasks().filter(task => task.state === "failed");
    const failureCount = this.failureCount(failedTasks);
    const displayMessage = phase === "error" && failureCount > 0 && !this.restriction ? "部分文件同步失败" : message;
    this.stageMessage = displayMessage;
    
    this.report({ phase, message: displayMessage, queued: counts.queued, failed: failureCount, completed: this.completed,
      operationTotal: this.operationTotal, operationCompleted: this.operationCompleted,
      conflicts: this.database.unresolvedConflictCount(), lastSuccess: this.lastSuccess, lastError: this.lastError,
      failedTasks, fileFailures: this.visibleFileFailures(), warnings: [...this.warnings], restriction: this.restriction,
      skippedFiles: this.visibleSkippedFiles(),
      pendingFiles: this.incompatiblePrompted && phase === "confirmation" ? [...this.skippedIncompatibleRemote.values()]
        .filter(file => !this.incompatibleChoices.has(pathKey(file.path)))
        .map(file => ({ ...file, source: "remote" as const, canIgnore: true })) : [],
      diagnostics: this.diagnostic });
  }

  private reportTaskSettled(task: SyncTask, outcome: "completed" | "skipped"): void {
    if (outcome === "completed") {
      this.completed++;
      if (task.kind === "download") this.invalidateLocal(task.path);
      if (task.kind === "local-rename") this.invalidateLocal();
    }
    else {
      this.transfers.remove(task.id);
      if (!this.protectedPaths.has(task.path, true)) this.skipPath(task.path, "任务条件已变化，已保留文件");
    }
    this.operationCompleted++;
    this.emit(this.stage || "transfer", this.stageMessage || "正在执行同步任务");
  }

  private finishStage(): void {
    if (this.diagnostic && this.stage) this.diagnostic.stages[this.stage] =
      (this.diagnostic.stages[this.stage] ?? 0) + performance.now() - this.stageStarted;
    this.stageStarted = performance.now();
  }

  private progress(phase: string, message: string): void {
    if (phase !== this.stage) { this.finishStage(); this.stage = phase; }
    if (Date.now() - this.lastProgressReport < 200) return;
    this.lastProgressReport = Date.now();
    this.emit(phase, message);
  }

  private failureCount(failedTasks = this.database.listFailedTasks().filter(task => task.state === "failed")): number {
    return new Set([...failedTasks.map((task) => pathKey(task.path)), ...this.visibleFileFailures().map((failure) => pathKey(failure.path))]).size;
  }

  private visibleFileFailures(): SyncFileFailure[] {
    return [...new Map([...this.pendingValidationFailures, ...this.fileFailures]
      .map(failure => [failure.id ?? pathKey(failure.path), failure])).values()];
  }

  private fileFailureCount(): number { return this.failureCount([]); }

  private pathFilter(): PathFilterOptions {
    if (this.compiledFilter && this.running) return this.compiledFilter;
    const settings = this.runSettings ?? this.settings();
    const filter = compilePathFilter({ syncObsidianConfig: settings.syncObsidianConfig,
      filterRules: settings.filterRules, pluginId: "yunpan-sync" });
    if (this.running) this.compiledFilter = filter;
    return filter;
  }

  private skipPath(path: string, reason: string): void {
    this.protectedPaths.add(path, reason, "both");
  }

  private deferMutation(path: string, reason: string): void {
    this.refreshForRetry = true;
    this.skipPath(path, reason + "，已保留两端内容，请重新检测");
  }

  private async checkRemoteTarget(task: SyncTask, recursive = false): Promise<void> {
    const { remote } = this.payload(task);
    if (this.remoteVerification && !await this.remoteVerification.current(task.path, remote, recursive)) {
      this.deferMutation(task.path, "云端文件的标识、版本或目录内容发生变化");
      if (requiresExplicitReview(task)) this.database.setReviewRequired(task.path, true);
      throw new TaskSkippedError("文件版本已变化");
    }
    this.throwIfCancelled();
  }

  private get direction(): SyncStrategy { return (this.runSettings ?? this.settings()).syncStrategy ?? "two-way"; }

  private protectUnstable(path: string): void {
    this.unstablePaths.add(pathKey(path));
    this.protectedPaths.add(path, "本地文件在同步期间持续变化，已保留两端文件，下次同步时重新检测", "local");
  }

  private async localSnapshot(path: string): Promise<SyncSnapshot> {
    // Editors often save via replace/rename. Re-open the file and re-hash
    // rather than accepting a small timestamp delta or a same-size edit.
    for (const delay of [0, 25, 50]) {
      if (delay) await this.work.waitFor(() => new Promise<void>(resolve => window.setTimeout(resolve, delay)));
      this.throwIfCancelled();
      try { return await readLocal(path, () => this.readSnapshot(path)); }
      catch (error) { if (!(error instanceof StaleTaskError)) throw error; }
    }
    this.protectUnstable(path);
    throw new TaskSkippedError("本地文件持续变化");
  }

  private async readSnapshot(path: string, countScan = true): Promise<SyncSnapshot> {
    const revision = this.mobileScan.revision;
    const current = await this.work.waitFor(() => this.vault.adapter.stat(path));
    if (!current || current.type !== "file") throw new StaleTaskError(`Local file disappeared while scanning: ${path}`);
    if (this.excludeSize(path, current.size, "local")) throw new TaskSkippedError("本地文件大小不在同步范围内");
    if (Platform.isMobileApp && countScan) {
      const cached = this.mobileScan.read(path, current);
      if (cached) {
        if (this.diagnostic) this.diagnostic.reusedFiles = (this.diagnostic.reusedFiles ?? 0) + 1;
        return cached;
      }
    }
    // Compare against the filesystem, not Obsidian's cached TFile.stat: on mobile the cache can be a few
    // milliseconds off, which would otherwise fail every scan with "Local file changed while scanning".
    const before = { size: current.size, mtime: current.mtime };
    const ctime = current.ctime;
    const source = await this.work.waitFor(() => openDesktopSource(this.vault.adapter, path))
      ?? memorySource(new Uint8Array(await this.work.waitFor(() => this.vault.adapter.readBinary(path))));
    try {
      if (this.excludeSize(path, source.size, "local")) throw new TaskSkippedError("本地文件大小不在同步范围内");
      const hashed = await hashSource(source, () => this.throwIfCancelled(), () => {
        this.progress("local-scan", `正在检查本地文件：${formatDisplayPath(path)}`);
      }, this.work);
      const after = await this.work.waitFor(() => this.vault.adapter.stat(path));
      if (!after || after.type !== "file" || after.size !== before.size || after.mtime !== before.mtime ||
        after.ctime !== ctime || source.size !== before.size) {
        throw new StaleTaskError(`Local file changed while scanning: ${path}`);
      }
      if (countScan && this.diagnostic) { this.diagnostic.localFiles++; this.diagnostic.localBytes += source.size; }
      if (Platform.isMobileApp && countScan) this.mobileScan.remember(path, current, hashed.fileHash, revision);
      return { hash: hashed.fileHash, ...before, kind: "file" };
    } finally { await source.close(); }
  }

  /** Resolve cached paths using directory entries, never stat()'s case-insensitive aliases. */
  private async coalesceLocalCache(entries: LocalDiskEntry[], filter: PathFilterOptions): Promise<LocalDiskEntry[]> {
    if (!this.vault.adapter || typeof (this.vault.adapter as unknown as { list?: unknown }).list !== "function") return entries;
    const directories = new Map<string, Map<string, LocalDiskEntry[]>>();
    const resolved = new Map<string, LocalDiskEntry | undefined>();
    const result = new Map<string, LocalDiskEntry>();
    const list = async (directory: string): Promise<Map<string, LocalDiskEntry[]>> => {
      const previous = directories.get(directory);
      if (previous) return previous;
      // A listing failure must stop planning; treating an unreadable directory as
      // empty could otherwise turn cached aliases into remote deletion tasks.
      const children = await this.work.waitFor(() => this.vault.adapter.list(directory));
      const indexed = new Map<string, LocalDiskEntry[]>();
      for (const [paths, kind] of [[children.files, "file"], [children.folders, "directory"]] as const) {
        for (const path of paths) {
          await this.work.step();
          const key = pathKey(path);
          const matches = indexed.get(key) ?? [];
          if (!matches.some(entry => entry.path === path)) matches.push({ path, kind });
          indexed.set(key, matches);
        }
      }
      directories.set(directory, indexed);
      return indexed;
    };
    const resolve = async (path: string): Promise<LocalDiskEntry | undefined> => {
      if (resolved.has(path)) return resolved.get(path);
      const parent = parentVaultPath(path);
      const actualParent = parent ? await resolve(parent) : undefined;
      if (parent && actualParent?.kind !== "directory") { resolved.set(path, undefined); return undefined; }
      const directory = actualParent?.path ?? "";
      const name = path.slice(path.lastIndexOf("/") + 1);
      const matches = (await list(directory)).get(pathKey(`${directory ? `${directory}/` : ""}${name}`)) ?? [];
      if (matches.length > 1) {
        throw new Error(`Local vault contains a case-insensitive path collision: ${matches.map(entry => entry.path).join(", ")}`);
      }
      const actual = matches[0];
      resolved.set(path, actual);
      if (actual) this.localPathAliases.set(pathKey(path), actual.path);
      else if (await this.work.waitFor(() => this.vault.adapter.stat(path))) {
        this.skipPath(path, "本地目录列表与文件状态不一致，已暂停同步此路径");
      }
      return actual;
    };
    for (const entry of entries) {
      await this.work.step();
      const kind = entry.kind;
      // Keep invalid/excluded paths for scanLocal's validation/protection, without
      // reading excluded directories or interpreting a literal backslash as '/'.
      let valid = !entry.path.includes("\\");
      try { normalizeVaultPath(entry.path); } catch { valid = false; }
      if (!valid || (shouldIgnorePath(entry.path, filter) && !(kind === "directory" && mayIncludeDescendant(entry.path, filter)))) {
        result.set(entry.path, { path: entry.path, kind });
        continue;
      }
      const actual = await resolve(entry.path);
      if (actual) {
        if (actual.path !== entry.path) this.staleLocalCache.add(pathKey(actual.path));
        result.set(actual.path, actual);
      }
    }
    return [...result.values()];
  }

  private async scanLocal(knownPaths?: Iterable<PathSnapshot>): Promise<Map<string, PathSnapshot>> {
    this.progress("local-scan", "正在检查本地文件…");
    const result = new Map<string, PathSnapshot>();
    const filter = this.pathFilter();
    this.localPathAliases.clear();
    const candidates = new Map<string, LocalDiskEntry>();
    for (const entry of this.vault.getAllLoadedFiles()) {
      if (entry.path) candidates.set(entry.path, { path: entry.path, kind: entry instanceof TFolder ? "directory" : "file" });
    }
    const canList = Boolean(this.vault.adapter && typeof (this.vault.adapter as unknown as { list?: unknown }).list === "function");
    // Baselines and persisted intents are additional lookup hints, not evidence
    // that a file exists. Only adapters that can verify those hints on disk may
    // use them; lightweight test/legacy adapters expose cache entries only.
    if (canList) {
      const addHint = (path: string, snapshot?: SyncSnapshot) => {
        if (path && snapshot) candidates.set(path, { path, kind: snapshot.kind });
      };
      if (knownPaths) for (const entry of knownPaths) addHint(entry.path, entry.snapshot);
      else for await (const batch of this.database.baseBatches()) for (const [path, snapshot] of batch) addHint(path, snapshot);
      for (const task of this.pendingPlanTasks()) {
        const payload = task.payload as LocalRenamePayload;
        addHint(task.path, payload.local);
        if (payload.conflictPath) addHint(payload.conflictPath, payload.local);
      }
    }
    const cachedEntries = await cooperativeSort([...candidates.values()],
      (left, right) => left.path.localeCompare(right.path), this.work);
    const entries = await this.coalesceLocalCache(cachedEntries, filter);
    for (const { path, kind } of entries) {
      await this.work.step();
      this.progress("local-scan", `正在检查本地文件：${formatDisplayPath(path)}`);
      try {
        if (path.includes("\\")) {
          throw new WindowsPathError("invalid-character", "\\", "文件名包含 Windows 不支持的字符", ["\\"]);
        }
        normalizeVaultPath(path);
      } catch (error) {
        if (error instanceof WindowsPathError) {
          this.recordFileFailure(path, error, "本地路径不支持同步");
          continue;
        }
        throw error;
      }
      if (shouldIgnorePath(path, filter) && !(kind === "directory" && mayIncludeDescendant(path, filter))) { this.protectedPaths.exclude(path, explainIgnoredPath(path, filter) ?? "路径过滤规则", "local"); continue; }
      if (this.protectedPaths.has(path)) continue;
      if (kind === "directory") {
        result.set(pathKey(path), { path, snapshot: { size: 0, mtime: 0, kind: "directory" } });
      } else {
        try {
          result.set(pathKey(path), { path, snapshot: await this.localSnapshot(path) });
        } catch (error) { if (!(error instanceof TaskSkippedError)) throw error; }
      }
    }
    if (filter.syncObsidianConfig) await this.scanObsidianConfig(result, filter);
    return result;
  }

  private recordFileFailure(path: string, error: Error, prefix?: string, nid?: string): void {
    const message = prefix ? `${prefix}：${path}。${error.message}` : error.message;
    const wrapped = error instanceof WindowsPathError
      ? new WindowsPathError(error.issue, error.segment, message, error.characters) : new Error(message);
    if (!this.fileFailures.some((failure) => pathKey(failure.path) === pathKey(path))) {
      this.fileFailures.push({ id: `scan:${nid ? `remote:${nid}` : `local:${path}`}`, source: nid ? "remote" : "local", nid, path, error: wrapped });
    }
    if (nid) this.protectedNids.add(nid);
    const root = this.settings().remoteRoot;
    const relative = nid && path.toLowerCase().startsWith(root.toLowerCase()) ? path.slice(root.length) : path;
    this.protectedPaths.add(relative, wrapped.message, nid ? "remote" : "local");
  }

  private async scanObsidianConfig(result: Map<string, PathSnapshot>, filter: PathFilterOptions): Promise<void> {
    if (!await this.vault.adapter.exists(".obsidian", false)) return;
    result.set(pathKey(".obsidian"), { path: ".obsidian", snapshot: { size: 0, mtime: 0, kind: "directory" } });
    const walk = async (directory: string): Promise<void> => {
      const listed = await this.vault.adapter.list(directory);
      for (const rawPath of listed.folders) {
        await this.work.step();
        const path = rawPath.replaceAll("\\", "/");
        try { normalizeVaultPath(path); }
        catch (error) {
          if (error instanceof WindowsPathError) { this.recordFileFailure(path, error, "本地路径不支持同步"); continue; }
          throw error;
        }
        if (shouldIgnorePath(path, filter) && !mayIncludeDescendant(path, filter)) { this.protectedPaths.exclude(path, explainIgnoredPath(path, filter) ?? "路径过滤规则", "local"); continue; }
        if (this.protectedPaths.has(path)) continue;
        result.set(pathKey(path), { path, snapshot: { size: 0, mtime: 0, kind: "directory" } });
        await walk(path);
      }
      for (const rawPath of listed.files) {
        await this.work.step();
        const path = rawPath.replaceAll("\\", "/");
        try { normalizeVaultPath(path); }
        catch (error) {
          if (error instanceof WindowsPathError) { this.recordFileFailure(path, error, "本地路径不支持同步"); continue; }
          throw error;
        }
        if (shouldIgnorePath(path, filter)) { this.protectedPaths.exclude(path, explainIgnoredPath(path, filter) ?? "路径过滤规则", "local"); continue; }
        if (this.protectedPaths.has(path)) continue;
        try {
          result.set(pathKey(path), { path, snapshot: await this.localSnapshot(path) });
        } catch (error) { if (!(error instanceof TaskSkippedError)) throw error; }
      }
    };
    await walk(".obsidian");
  }

  private async remoteMap(): Promise<Map<string, PathSnapshot>> {
    const result = new Map<string, PathSnapshot>();
    const nameIssues = new Map<string, WindowsPathError | null>();
    const nameIssue = (node: RemoteNode): WindowsPathError | undefined => {
      const chain: RemoteNode[] = [];
      let current: RemoteNode | undefined = node;
      const seen = new Set<string>();
      let issue: WindowsPathError | undefined;
      while (current && !seen.has(current.nid)) {
        seen.add(current.nid);
        if (nameIssues.has(current.nid)) { issue = nameIssues.get(current.nid) ?? undefined; break; }
        chain.push(current);
        try { validateWindowsPathSegment(current.name); }
        catch (error) { if (error instanceof WindowsPathError) { issue = error; break; } throw error; }
        current = this.database.getRemoteNode(current.pid);
      }
      for (const part of chain) nameIssues.set(part.nid, issue ?? null);
      return issue;
    };
    let total = 0;
    let matched = 0;
    for await (const batch of this.database.remoteNodeBatches(this.settings().remoteRoot)) {
      for (const node of batch) {
        total++;
        await this.work.step();
        if (node.path.toLowerCase().startsWith(this.settings().remoteRoot.toLowerCase())) matched++;
        if (this.diagnostic) { this.diagnostic.remoteNodes = total; this.diagnostic.matchedNodes = matched; }
        this.progress("remote-map", `正在检查需要同步的文件…（已检查 ${total.toLocaleString("en-US")} 项）`);
        let path: string | undefined;
        try {
          const root = this.settings().remoteRoot.toLowerCase();
          if (node.path.toLowerCase().startsWith(root)) {
            const issue = nameIssue(node);
            if (issue) throw issue;
          }
          path = remoteToVaultPath(this.settings().remoteRoot, node.path);
        } catch (error) {
          if (error instanceof Error && error.message === "Remote path is outside the bound root") continue;
          if (error instanceof WindowsPathError) {
            const remotePath = node.path.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
            let filterPath: string | undefined;
            try { filterPath = remoteToFilterPath(this.settings().remoteRoot, node.path); } catch { /* outside the bound root */ }
            const ignored = filterPath ? explainFilterIgnoredPath(filterPath, this.pathFilter()) : undefined;
            if (ignored) {
              this.protectedPaths.exclude(filterPath ?? remotePath, ignored, "remote", node.isDir ? undefined : node.size);
              this.protectedNids.add(node.nid);
              continue;
            }
            // Protect names that exceed the Android segment limit while the
            // user decides whether to skip this run or save an exclusion.
            // Other validation errors retain their existing retry semantics.
            if (error.issue === "segment-too-long" && (error.message.includes("Android") || error.message.includes("字节"))) {
              const subject = node.isDir ? "目录名" : "文件名";
              const reason = error.message.includes("Android") || error.message.includes("字节")
                ? `${subject}超过当前 Android 文件系统的 255 字节限制，无法下载到本地；云端文件仍保留`
                : `${subject}超过当前设备限制，无法下载到本地；云端文件仍保留`;
              const relativePath = filterPath ?? remotePath;
              this.skippedIncompatibleRemote.set(node.nid, { path: relativePath, nid: node.nid, reason, size: node.size });
              this.protectedPaths.add(relativePath, reason, "remote", node.size);
              this.protectedPaths.markCanIgnore(relativePath);
              this.protectedNids.add(node.nid);
              continue;
            }
            this.recordFileFailure(node.path, error, "远端路径不支持同步", node.nid);
            continue;
          }
          throw error;
        }
        if (!path) continue;
        if (shouldIgnorePath(path, this.pathFilter()) && !(node.isDir && mayIncludeDescendant(path, this.pathFilter()))) {
          this.protectedPaths.exclude(path, explainIgnoredPath(path, this.pathFilter()) ?? "路径过滤规则", "remote"); this.protectedNids.add(node.nid); continue;
        }
        if (!node.isDir && this.excludeSize(path, node.size, "remote")) { this.protectedNids.add(node.nid); continue; }
        const key = pathKey(path);
        if (result.has(key)) throw new Error(`Bound remote directory contains a case-insensitive path collision: ${path}`);
        result.set(key, { path, snapshot: remoteSnapshot(node) });
      }
    }
    if (this.diagnostic) this.diagnostic.matchedNodes = matched;
    return result;
  }

  private async ensureRemoteRoot(force = false): Promise<number> {
    const cursor = this.database.getCursor(this.accountKey);
    if (!force && cursor?.bgsp === directorySnapshotScope(this.settings().remoteRoot) && cursor.gsp?.startsWith("exists:")) return 0;
    if (this.direction.startsWith("receive-")) {
      if (cursor?.gsp?.startsWith("missing:")) throw new Error("仅接收模式下无法创建云端目录，请先选择已有的云端目录");
      return 0;
    }
    const segments = this.settings().remoteRoot.split("/").filter(Boolean);
    let current = "";
    let created = 0;
    for (const segment of segments) {
      this.throwIfCancelled();
      current += `/${segment}`;
      if (!force && this.database.hasRemoteDirectory(current)) continue;
      try {
        await this.api.call("File.mkdir", { fname: `${current}/` });
        this.throwIfCancelled();
        created++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isAlreadyExistingRemoteNodeError(error)) throw error;
      }
    }
    return created;
  }

  private async planTasks(indexer?: RemoteIndexer, review?: ReadonlySet<string>): Promise<() => Promise<void>> {
    // Do not hold a SQL transaction open across a modal or filesystem waits.
    // Only publish shared history after the user and preflight accept this plan.
    const pendingBases: Array<() => void> = [];
    this.planTaskIndex = new Map(this.database.listPendingTasks().map(task => [`${task.kind}:${pathKey(task.path)}`, task]));
    const remote = await this.remoteMap();
    const base = new Map<string, PathSnapshot>();
    for await (const batch of this.database.baseBatches()) {
      for (const [path, snapshot] of batch) {
        await this.work.step();
        if (base.has(pathKey(path))) throw new Error(`Sync baseline contains a case-insensitive path collision: ${path}`);
        base.set(pathKey(path), { path, snapshot });
        if (shouldIgnorePath(path, this.pathFilter()) && !(snapshot.kind === "directory" && mayIncludeDescendant(path, this.pathFilter()))) {
          this.protectedPaths.exclude(path, explainIgnoredPath(path, this.pathFilter()) ?? "路径过滤规则", snapshot.nid ? "remote" : "local");
        } else if (snapshot.nid && this.protectedNids.has(snapshot.nid)) {
          const failure = this.fileFailures.find(item => item.nid === snapshot.nid);
          const skipped = this.skippedIncompatibleRemote.get(snapshot.nid);
          if (skipped && pathKey(path) !== pathKey(skipped.path)) {
            // A renamed node has one visible skip record at its current remote
            // path. Its old baseline/local path still needs deletion protection.
            this.protectedPaths.protect(path);
          } else {
            this.protectedPaths.add(path, skipped?.reason ?? failure?.error.message ?? "云端文件名不合法，已保留原文件", "remote", skipped?.size);
            if (skipped) this.protectedPaths.markCanIgnore(path);
          }
        } else if (snapshot.kind === "file") this.excludeSize(path, snapshot.size, snapshot.nid ? "remote" : "local");
      }
    }
    const local = await this.scanLocal(base.values());
    if (indexer?.uncertainDirectories.size) {
      for (const [key, entry] of new Map([...base, ...local, ...remote])) {
        const current = remote.get(key);
        const path = joinRemotePath(this.settings().remoteRoot, entry.path);
        if ((!current && indexer.listingUncertain(path)) || indexer.retainedNodes.has(current?.snapshot.nid ?? "") ||
          (!local.has(key) && indexer.uncertainDirectories.has(path.toLowerCase() + "/"))) {
          this.skipPath(entry.path, "云端目录列表与总数不一致，已保留上次记录，下次同步时重新核对");
        }
      }
    }
    // Protect both identities when an excluded file was renamed remotely.
    const protectedBaseNids = new Set([...base.values()].filter(entry => this.protectedPaths.has(entry.path))
      .map(entry => entry.snapshot.nid).filter(Boolean));
    for (const entry of remote.values()) {
      await this.work.step();
      if (entry.snapshot.nid && protectedBaseNids.has(entry.snapshot.nid)) {
        this.protectedPaths.add(entry.path, "对应文件不参与同步", "both");
      }
    }
    for (const task of this.database.listPendingTasks()) {
      await this.work.step();
      if (!permitsTask(this.direction, task)) {
        this.discardAfterPreflight.add(task.id);
        continue;
      }
      const node = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
      let invalid = false;
      try {
        validateTaskPath(task.path);
        const payload = task.payload as { destination?: string; sourcePath?: string };
        if (payload.destination) validateTaskPath(payload.destination);
        if (payload.sourcePath) normalizeVaultPath(payload.sourcePath);
      } catch { invalid = true; }
      const staleRemote = node && ["download", "recycle"].includes(task.kind) &&
        node.path.replace(/\/+$/, "") !== `${this.settings().remoteRoot}${task.path}`.replace(/\/+$/, "");
      const renamePayload = task.payload as LocalRenamePayload;
      if (task.kind === "local-rename" && !renamePayload.conflict) {
        const target = remote.get(pathKey(renamePayload.destination ?? ""));
        const identity = task.nid ?? renamePayload.remote?.nid ?? renamePayload.base?.nid;
        if (!target || (identity && target.snapshot.nid !== identity) || target.path !== renamePayload.destination) {
          // A persisted local rename is only valid while its cloud destination
          // still belongs to that object. Replan obsolete cache-era intents.
          this.discardAfterPreflight.add(task.id);
        } else {
          const actual = local.get(pathKey(task.path));
          if (actual && actual.path !== task.path) {
            this.database.updateTaskPlan(task.id, task.nid, renamePayload, actual.path);
            this.database.retryTask(task.id);
          }
        }
      }
      if (!node && task.nid && ["download", "recycle"].includes(task.kind)) {
        this.protectedPaths.add(task.path, "旧任务对应的云端文件已不存在，已保留原文件", "both");
      }
      if (invalid || staleRemote || this.taskProtected(task)) {
        this.discardAfterPreflight.add(task.id);
        if (invalid && !node) this.protectedPaths.add(task.path, "旧文件名任务已失效，请重新检测", "both");
      }
    }
    // Some Android rename notifications are lost while Obsidian refreshes its
    // cache. A changed spelling of the same baseline path is enough to recover a
    // case-only rename without guessing identity from file content.
    const renamedTrees: string[] = [];
    for (const entry of await cooperativeSort([...local.values()],
      (left, right) => left.path.split("/").length - right.path.split("/").length, this.work)) {
      const key = pathKey(entry.path);
      const previous = base.get(key);
      if (!previous || previous.path === entry.path || renamedTrees.some(root => key.startsWith(`${root}/`))) continue;
      const covered = this.pendingPlanTasks().some(task => ["rename", "move", "local-rename"].includes(task.kind) &&
        (pathKey(task.path) === key || key.startsWith(`${pathKey(task.path)}/`)));
      if (!covered && !this.direction.startsWith("receive-")) this.recordRename(previous.path, entry.path);
      if (entry.snapshot.kind === "directory") renamedTrees.push(key);
    }
    await this.reconcileLocalRenames(remote, base, pendingBases);
    await this.retireCoveredRenames();
    for (const task of this.pendingPlanTasks()) {
      const payload = task.payload as LocalRenamePayload;
      if (task.kind === "local-rename" && payload.conflict && !local.has(pathKey(task.path)) &&
        (!payload.conflictPath || !local.has(pathKey(payload.conflictPath)))) this.discardAfterPreflight.add(task.id);
    }
    // The rename can reach disk just before shutdown, before its conflict record
    // is saved. Recover from the persisted destination before replanning drops
    // the original download intent as an ordinary cloud-only download.
    for (const task of this.pendingPlanTasks()) {
      await this.work.step();
      const payload = task.payload as LocalRenamePayload;
      if (task.kind !== "download" || !payload.conflict || !payload.conflictPath || local.has(pathKey(task.path))) continue;
      const copy = local.get(pathKey(payload.conflictPath));
      if (copy && payload.local && snapshotsEqual(copy.snapshot, payload.local)) {
        this.database.recordConflict(task.path, payload.conflictPath, payload.conflictMetadata);
      }
    }
    for (const task of this.pendingPlanTasks()) {
      if (this.taskProtected(task)) this.discardAfterPreflight.add(task.id);
    }
    // Excluded subtrees and their ancestors cannot be rewritten as a side effect.
    for (const map of [local, remote, base]) {
      for (const [key, entry] of map) {
        await this.work.step();
        if (this.protectedPaths.has(entry.path, true)) map.delete(key);
      }
    }
    this.conflictPaths = new Set(this.pendingPlanTasks().flatMap(task => {
      const path = (task.payload as LocalRenamePayload).conflictPath;
      return path ? [pathKey(path)] : [];
    }));
    const currentCursor = this.database.getCursor(this.accountKey);
    this.database.requeueStaleCompletedRecycleTasks(
      new Map([...remote].map(([key, entry]) => [key, { nid: entry.snapshot.nid ?? "", version: entry.snapshot.version }])),
      new Set(local.keys()),
      currentCursor?.remoteVersion,
      (path, snapshot) => pendingBases.push(() => this.database.putBase(path, snapshot)),
    );
    for (const task of this.pendingPlanTasks()) {
      if (task.kind !== "recycle") continue;
      const key = pathKey(task.path);
      if (!remote.has(key)) this.discardAfterPreflight.add(task.id);
      // A retained recycle receipt may have been requeued before a cancelled preview.
      const receipt = task.payload as PlannedChange & { recycledAtRemoteVersion?: number };
      if (!base.has(key) && receipt.recycledAtRemoteVersion !== undefined) {
        const snapshot = receipt.remote ?? receipt.base;
        if (snapshot) base.set(key, { path: task.path, snapshot });
      }
    }
    const deferredBaseKeys = await this.projectStructuralTasks(local, remote, base);
    if (!this.direction.startsWith("send-")) {
      for (const key of await this.planRemoteRenames(local, remote, base)) deferredBaseKeys.add(key);
    }
    for (const task of this.pendingPlanTasks()) {
      if ((task.kind === "upload" || task.kind === "mkdir") && !local.has(pathKey(task.path))) this.discardAfterPreflight.add(task.id);
    }
    // Directory metadata does not describe edits to its descendants. A deletion
    // conflicts with changes anywhere in the surviving tree.
    const directoryDeletionConflicts = new Set<string>();
    const renamedDeletionConflicts = new Set([...local].filter(([key, entry]) =>
      base.has(key) && base.get(key)!.path !== entry.path && !remote.has(key)).map(([key]) => key));
    for (const [key, entry] of base) {
      await this.work.step();
      const localDirectory = local.get(key)?.snapshot.kind === "directory";
      const remoteDirectory = remote.get(key)?.snapshot.kind === "directory";
      if (entry.snapshot.kind !== "directory" || localDirectory === remoteDirectory) continue;
      const survivor = localDirectory ? local : remote;
      if (!await this.localTreeMatchesBase(entry.path, survivor, base)) directoryDeletionConflicts.add(key);
    }
    const paths = new Set([...local.keys(), ...remote.keys(), ...base.keys()]);
    const ordered = await cooperativeSort([...paths], (left, right) => {
      const directoryDifference = Number(local.get(right)?.snapshot.kind === "directory") - Number(local.get(left)?.snapshot.kind === "directory");
      return directoryDifference || left.split("/").length - right.split("/").length || left.localeCompare(right);
    }, this.work);
    const recycledDirectories: string[] = [];
    const protectedDirectories: string[] = [];
    const restoredRemoteDirectories: string[] = [];
    const conflictUploads: Array<{ task: SyncTask; destination: string }> = [];
    // A path with identical local/remote content has no transfer task, but it
    // still establishes a usable three-way baseline. Keep these candidates so
    // an initial bind (or an upgrade from a metadata-only baseline) can fill in
    // the content required by a later text merge.
    const baseContentCandidates: Array<{ path: string; hash: string }> = [];
    let offset = 0;
    while (offset < ordered.length) {
      const started = performance.now();
      this.database.taskBatch(() => {
        let processed = 0;
        while (offset < ordered.length && processed++ < 100 && (processed === 1 || performance.now() - started < 8)) {
          const key = ordered[offset++]!;
          if (protectedDirectories.some(prefix => key.startsWith(prefix)) || this.protectedPaths.has(key)) continue;
          const localEntry = local.get(key);
          const remoteEntry = remote.get(key);
          const baseEntry = base.get(key);
          const path = localEntry?.path ?? remoteEntry?.path ?? baseEntry!.path;
          // Only a successful parent recycle can retire its descendants' baselines.
          if (recycledDirectories.some(prefix => key.startsWith(prefix))) continue;
          if (baseEntry && baseEntry.path !== path) {
            const old = baseEntry.path;
            pendingBases.push(() => this.database.moveBase(old, path));
            baseEntry.path = path;
          }
          const restoringTree = restoredRemoteDirectories.some(prefix => key.startsWith(prefix));
          const syncStrategy = this.direction;
          const conflictStrategy = this.runSettings?.conflictStrategy ?? "clean-merge";
          const treeConflict = directoryDeletionConflicts.has(key) || renamedDeletionConflicts.has(key);
          const strict = syncStrategy === "send-only" || syncStrategy === "receive-only";
          let decision = treeConflict && syncStrategy === "two-way"
            ? { action: "conflict" as const, reason: "Directory deletion conflicts with changes in its tree", resolution: conflictStrategy }
            : planThreeWay(restoringTree ? undefined : baseEntry?.snapshot, localEntry?.snapshot, remoteEntry?.snapshot,
              { syncStrategy, conflictStrategy });
          if ((treeConflict && strict) || decision.preserve) {
            this.skipPath(path, treeConflict ? "单向同步已保留有独立变更的目录或文件" : decision.reason);
            continue;
          }
          // A full manual comparison can establish that a declined operation
          // no longer exists. Never clear the hold on cancellation, a filtered
          // path, an automatic pass or an unrelated single-item retry.
          if (review?.has(key) && (decision.action === "drop-base" ||
            (decision.action === "none" && snapshotsEqual(localEntry?.snapshot, remoteEntry?.snapshot)))) {
            pendingBases.push(() => this.database.setReviewRequired(path, false));
          }
          // Explicit winners are direct writes. They do not need a placeholder
          // conflict-copy upload, its quota, or a write invented after review.
          if (decision.action === "conflict" && localEntry?.snapshot.kind === "file" && remoteEntry?.snapshot.kind === "file") {
            if (decision.resolution === "local-wins") decision = { ...decision, action: "upload" };
            if (decision.resolution === "remote-wins") decision = { ...decision, action: "download" };
          }
          if ((decision.action === "download" || decision.action === "conflict") &&
            remoteEntry?.snapshot.kind === "directory" && localEntry?.snapshot.kind !== "directory") {
            restoredRemoteDirectories.push(`${key}/`);
          }
          if ((decision.action === "download" && localEntry?.snapshot.kind === "directory" && remoteEntry?.snapshot.kind === "file") ||
            (decision.action === "upload" && remoteEntry?.snapshot.kind === "directory" && localEntry?.snapshot.kind === "file")) {
            // The replacement owns the previous tree. Never schedule separate
            // deletes that can remove its children before the new file is ready.
            protectedDirectories.push(key + "/");
            for (const pending of this.pendingPlanTasks()) {
              if (pathKey(pending.path).startsWith(key + "/")) this.discardAfterPreflight.add(pending.id);
            }
            if (decision.action === "download") this.replacingLocalTrees.set(path, new Map());
          }
          const nextKind = decision.action === "upload" ? localEntry?.snapshot.kind === "directory" ? "mkdir" : "upload"
            : decision.action === "delete-remote" ? "recycle"
            : ["download", "delete-local", "conflict"].includes(decision.action) ? "download" : undefined;
          for (const kind of ["upload", "download", "mkdir", "recycle"] as const) {
            const pending = this.planTaskIndex.get(`${kind}:${key}`);
            if (pending && kind !== nextKind) this.discardAfterPreflight.add(pending.id);
          }
          const id = crypto.randomUUID();
          const mayMerge = decision.action === "conflict" && localEntry?.snapshot.kind === "file" &&
            remoteEntry?.snapshot.kind === "file" && Boolean(baseEntry?.snapshot.hash) &&
            mayStoreMergeBase(path, Math.max(localEntry.snapshot.size, remoteEntry.snapshot.size)) &&
            this.database.hasBaseContent(path, baseEntry!.snapshot.hash!);
          const payload = { local: localEntry?.snapshot, sourcePath: localEntry?.sourcePath, ...(mayMerge ? { mayMerge } : {}),
            derivedFrom: localEntry?.derivedFrom,
            remote: remoteEntry?.snapshot, base: baseEntry?.snapshot,
            resolution: decision.resolution, syncStrategy, conflictStrategy,
            conflict: decision.action === "conflict", remoteDeleted: decision.action === "conflict" && !remoteEntry };
          if (decision.action === "upload") this.enqueuePlan({ id, kind: localEntry?.snapshot.kind === "directory" ? "mkdir" : "upload", path, payload });
          else if (decision.action === "download") this.enqueuePlan({ id, kind: "download", path, nid: remoteEntry?.snapshot.nid, payload });
          else if (decision.action === "delete-remote") {
            this.database.enqueue({ id, kind: "recycle", path, nid: remoteEntry?.snapshot.nid, payload });
            if (remoteEntry?.snapshot.kind === "directory") recycledDirectories.push(`${key}/`);
          }
          else if (decision.action === "delete-local") this.enqueuePlan({ id, kind: "download", path, payload: { ...payload, remoteDeleted: true } });
          else if (decision.action === "conflict") {
            const task = this.enqueuePlan({ id, kind: "download", path, nid: remoteEntry?.snapshot.nid, payload });
            if (localEntry) {
              const conflictPath = this.allocateConflictPath(task, local, remote);
              conflictUploads.push({ task, destination: conflictPath });
              if (localEntry.snapshot.kind === "directory") {
                protectedDirectories.push(`${key}/`);
                for (const pending of this.pendingPlanTasks()) {
                  if (pathKey(pending.path).startsWith(`${key}/`)) this.discardAfterPreflight.add(pending.id);
                }
              }
            }
          }
          else if (decision.action === "drop-base") pendingBases.push(() => this.database.deleteBase(path));
          else if (decision.action === "none" && remoteEntry && !deferredBaseKeys.has(key)) {
            if (localEntry && snapshotsEqual(localEntry.snapshot, remoteEntry.snapshot)) {
              const previous = baseEntry?.snapshot;
              const next = remoteEntry.snapshot;
              if (!previous || previous.kind !== next.kind || previous.nid !== next.nid || previous.hash !== next.hash ||
                previous.mtime !== next.mtime || previous.size !== next.size || previous.version !== next.version) {
                pendingBases.push(() => this.database.putBase(path, next));
              }
              const localSnapshot = localEntry?.snapshot;
              const remoteSnapshot = remoteEntry.snapshot;
              if (localSnapshot?.kind === "file" && remoteSnapshot.kind === "file" &&
                localSnapshot.hash && remoteSnapshot.hash &&
                localSnapshot.hash.toLowerCase() === remoteSnapshot.hash.toLowerCase() &&
                mayStoreMergeBase(path, localSnapshot.size) &&
                !this.database.hasBaseContent(path, remoteSnapshot.hash)) {
                baseContentCandidates.push({ path, hash: remoteSnapshot.hash });
              }
            }
          }
        }
      });
      this.progress("plan", "正在准备同步…");
      await this.work.step(true);
    }
    if (this.replacingLocalTrees.size) {
      for (const entry of local.values()) {
        await this.work.step();
        const parent = parentVaultPath(entry.path);
        const group = this.replacingLocalTrees.get(parent) ?? new Map<string, SyncSnapshot>();
        group.set(entry.path, entry.snapshot);
        this.replacingLocalTrees.set(parent, group);
      }
    }
    for (const { task, destination } of conflictUploads) await this.planConflictUploads(task, local, destination);
    // Re-check persisted work and its derived writes after planning as well.
    for (const task of this.pendingPlanTasks()) {
      if (this.protectedPaths.has(task.path, true) || !permitsTask(this.direction, task)) this.discardAfterPreflight.add(task.id);
    }
    return async () => {
      for (let i = 0; i < pendingBases.length; i += 100) {
        this.throwIfCancelled();
        this.database.transaction(() => {
          for (const apply of pendingBases.slice(i, i + 100)) apply();
        });
        await this.work.step();
      }
      for (const candidate of baseContentCandidates) {
        await this.work.step();
        await this.captureLocalTextBase(candidate.path, candidate.hash);
      }
    };
  }

  /** Refresh snapshots without resetting a pending task's retry state. */
  private enqueuePlan(task: Parameters<SyncDatabase["enqueue"]>[0]): SyncTask {
    const key = `${task.kind}:${pathKey(task.path)}`;
    const existing = this.planTaskIndex.get(key);
    this.discardAfterPreflight.delete(existing?.id ?? "");
    if (existing) {
      const previous = existing.payload as LocalRenamePayload;
      const payload = { ...task.payload as object, ...(previous.conflictPath ? { conflictPath: previous.conflictPath, conflictMetadata: previous.conflictMetadata } : {}) };
      this.database.updateTaskPlan(existing.id, task.nid, payload, task.path);
      const repairedPath = existing.path !== task.path;
      if (repairedPath) this.database.retryTask(existing.id);
      const refreshed = { ...existing, path: task.path, nid: task.nid, payload,
        ...(repairedPath && ["failed", "retry"].includes(existing.state) ? { state: "retry" as const, nextRunAt: 0 } : {}) };
      this.planTaskIndex.set(key, refreshed);
      return refreshed;
    }
    this.database.enqueue(task);
    const queued: SyncTask = { ...task, state: "queued", attempt: 0, nextRunAt: task.nextRunAt ?? Date.now() };
    this.planTaskIndex.set(key, queued);
    return queued;
  }

  private allocateConflictPath(task: SyncTask, local: Map<string, PathSnapshot>, remote: Map<string, PathSnapshot>): string {
    const payload = task.payload as LocalRenamePayload;
    if (payload.conflictPath) return payload.conflictPath;
    const at = new Date();
    const deviceName = this.settings().deviceName;
    const kind = payload.local?.kind ?? "file";
    for (let sequence = 0; sequence < 10_000; sequence++) {
      const name = buildConflictName(task.path, deviceName, at, sequence, kind);
      if (local.has(pathKey(name.path)) || remote.has(pathKey(name.path)) || this.conflictPaths.has(pathKey(name.path))) continue;
      this.conflictPaths.add(pathKey(name.path));
      payload.conflictPath = name.path;
      payload.conflictMetadata = { sourcePath: task.path, kind, deviceName, namedAt: at.getTime(), nameShortened: name.nameShortened };
      this.database.updateTaskPayload(task.id, payload);
      return name.path;
    }
    throw new Error(`无法为冲突副本分配名称，已保留原内容：${task.path}`);
  }

  private async planConflictUploads(task: SyncTask, local: Map<string, PathSnapshot>, destination: string): Promise<void> {
    const sourceKey = pathKey(task.path);
    const file = local.get(sourceKey);
    const entries = file?.snapshot.kind === "file" ? [[sourceKey, file] as const] : local;
    for (const [key, entry] of entries) {
      await this.work.step();
      if (key !== sourceKey && !key.startsWith(`${sourceKey}/`)) continue;
      this.enqueuePlan({ id: crypto.randomUUID(), kind: entry.snapshot.kind === "directory" ? "mkdir" : "upload",
        path: `${destination}${entry.path.slice(task.path.length)}`,
        payload: { local: { ...entry.snapshot, nid: undefined }, sourcePath: entry.sourcePath ?? entry.path,
          ...((task.payload as PlannedChange).mayMerge ? { mergeTarget: task.path } : {}), derivedFrom: task.id } });
    }
    this.database.updateTaskPayload(task.id, { ...task.payload as object, conflictPlanned: true });
  }

  /** Project structural intents onto snapshots; no local or cloud files change here. */
  private async projectStructuralTasks(local: Map<string, PathSnapshot>, remote: Map<string, PathSnapshot>, base: Map<string, PathSnapshot>): Promise<Set<string>> {
    const deferred = new Set<string>();
    for (const task of this.pendingPlanTasks()) {
      await this.work.step();
      if (task.kind === "rename" || task.kind === "move") {
        const payload = task.payload as RemoteRenamePayload;
        // The intermediate endpoint is persisted before File.move. It is only the source
        // after the index confirms that the move actually succeeded.
        const intermediate = payload.intermediatePath ? remote.get(pathKey(payload.intermediatePath)) : undefined;
        const source = intermediate && (!task.nid || intermediate.snapshot.nid === task.nid)
          ? payload.intermediatePath! : task.path;
        await this.relocateSnapshotTree(remote, source, payload.destination);
        for (const key of await this.relocateSnapshotTree(base, task.path, payload.destination)) deferred.add(key);
      } else if (task.kind === "local-rename") {
        const payload = task.payload as LocalRenamePayload;
        if (payload.conflict) {
          const destination = this.allocateConflictPath(task, local, remote);
          await this.relocateSnapshotTree(local, task.path, destination, true, task.id);
          await this.removeSnapshotTree(base, pathKey(payload.basePath ?? task.path));
          await this.removeSnapshotTree(base, pathKey(task.path));
          this.database.updateTaskPayload(task.id, { ...payload, conflictPlanned: true });
        } else {
          await this.relocateSnapshotTree(local, task.path, payload.destination, true, task.id);
          for (const key of await this.relocateSnapshotTree(base, task.path, payload.destination)) deferred.add(key);
        }
      }
    }
    return deferred;
  }

  private excludeSize(path: string, size: number | undefined, source: SkippedFileSource = "both"): boolean {
    const reason = fileSizeExclusion(size, this.runSettings ?? this.settings());
    if (!reason) return false;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) this.protectedPaths.add(path, reason, source);
    else this.protectedPaths.exclude(path, reason, source, size);
    return true;
  }

  private taskProtected(task: SyncTask): boolean {
    const payload = task.payload as LocalRenamePayload & { sourcePath?: string };
    const paths = [task.path, payload.destination, payload.sourcePath].filter((path): path is string => Boolean(path));
    return paths.some(path => this.protectedPaths.has(path, true) || shouldIgnorePath(path, this.pathFilter())) ||
      [payload.local, payload.remote, payload.base].some(snapshot => snapshot?.kind === "file" &&
        this.excludeSize(task.path, snapshot.size, snapshot.nid ? "remote" : "local"));
  }

  /** Compare reviewed membership with the disk, including uncached files, before moving any child. */
  private async validateLocalDeletions(tasks: SyncTask[]): Promise<SyncTask[]> {
    const directories = new Set<string>();
    const children = new Map<string, Map<string, SyncSnapshot>>();
    for (const task of tasks) {
      const { remoteDeleted, conflict, local } = this.payload(task);
      if (task.kind !== "download" || !remoteDeleted || conflict || !local) continue;
      if (local.kind === "directory") directories.add(task.path);
      const parent = parentVaultPath(task.path);
      const group = children.get(parent) ?? new Map<string, SyncSnapshot>();
      group.set(task.path, local);
      children.set(parent, group);
    }
    if (!directories.size) return tasks;
    for (const root of directories) {
      if (directories.has(parentVaultPath(root))) continue;
      try {
        if (!await this.matchesDeletionTree(root, children)) this.skipPath(root, "确认期间目录内容发生变化，已保留整个目录");
      } catch (error) {
        if (!(error instanceof StaleTaskError || error instanceof TaskSkippedError)) throw error;
        this.skipPath(root, "无法确认目录内容，已保留整个目录");
      }
    }
    return tasks.filter(task => !this.protectedPaths.has(task.path, true));
  }

  private async matchesDeletionTree(root: string, children: Map<string, Map<string, SyncSnapshot>>, original = root): Promise<boolean> {
    const adapter = this.vault.adapter;
    const folders = [root];
    for (const path of folders) {
      this.throwIfCancelled();
      if ((await adapter.stat(path))?.type !== "folder") return false;
      const expected = children.get(original + path.slice(root.length));
      const listed = await readLocal(path, () => adapter.list(path));
      if ((expected?.size ?? 0) !== listed.files.length + listed.folders.length) return false;
      for (const folder of listed.folders) {
        if (expected?.get(original + folder.slice(root.length))?.kind !== "directory") return false;
        folders.push(folder);
      }
      for (const file of listed.files) {
        const snapshot = expected?.get(original + file.slice(root.length));
        if (!snapshot?.hash || snapshot.kind !== "file" ||
          !snapshotsEqual(snapshot, await readLocal(file, () => this.readSnapshot(file, false)))) return false;
      }
    }
    return true;
  }

  private async executeChecked(task: SyncTask, execute: () => Promise<void>): Promise<void> {
    this.throwIfCancelled();
    validateTaskPath(task.path);
    if (!permitsTask(this.direction, task)) throw new TaskSkippedError("任务与当前同步方向不符，已保留两端内容");
    const payload = task.payload as LocalRenamePayload & { sourcePath?: string };
    if (payload.destination) validateTaskPath(payload.destination);
    if (payload.sourcePath) normalizeVaultPath(payload.sourcePath);
    const checkLocal = async (path: string, recursive: boolean): Promise<void> => {
      const stat = await this.vault.adapter.stat(path);
      if (stat?.type === "file") this.excludeSize(path, stat.size, "local");
      else if (stat?.type === "folder" && recursive) {
        const listed = await this.vault.adapter.list(path);
        for (const child of [...listed.files, ...listed.folders]) {
          await this.work.step();
          if (shouldIgnorePath(child, this.pathFilter())) this.protectedPaths.exclude(child, explainIgnoredPath(child, this.pathFilter()) ?? "路径过滤规则", "local");
          else await checkLocal(child, true);
        }
      }
    };
    const recursive = task.kind === "recycle" || task.kind === "local-rename" || task.kind === "rename" || task.kind === "move" ||
      (task.kind === "download" && Boolean((task.payload as { remoteDeleted?: boolean }).remoteDeleted || payload.conflict));
    await checkLocal(payload.sourcePath ?? task.path, recursive);
    if (payload.destination) await checkLocal(payload.destination, recursive);
    const current = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
    if (current && !current.isDir) this.excludeSize(task.path, current.size, "remote");
    if (this.taskProtected(task)) {
      this.transfers.remove(task.id);
      this.publishTransfers(true);
      throw new TaskSkippedError("文件或目录包含不参与同步的内容，已保留两端文件");
    }
    if (task.kind === "recycle") {
      await this.checkRemoteTarget(task, true);
      if (await this.vault.adapter.stat(task.path)) {
        this.deferMutation(task.path, "本地文件已重新出现，已取消云端回收");
        throw new TaskSkippedError("本地文件已重新出现");
      }
    }
    this.throwIfCancelled();
    await execute();
  }

  private async planRemoteRenames(
    local: Map<string, PathSnapshot>,
    remote: Map<string, PathSnapshot>,
    base: Map<string, PathSnapshot>,
  ): Promise<Set<string>> {
    const remoteByNid = new Map<string, PathSnapshot>();
    for (const entry of remote.values()) {
      await this.work.step();
      if (entry.snapshot.nid) remoteByNid.set(entry.snapshot.nid, entry);
    }
    const candidates: Array<{ baseEntry: PathSnapshot; remoteEntry: PathSnapshot }> = [];
    for (const baseEntry of base.values()) {
      await this.work.step();
      const remoteEntry = baseEntry.snapshot.nid ? remoteByNid.get(baseEntry.snapshot.nid) : undefined;
      if (remoteEntry && baseEntry.path !== remoteEntry.path && baseEntry.snapshot.kind === remoteEntry.snapshot.kind) {
        candidates.push({ baseEntry, remoteEntry });
      }
    }
    const orderedCandidates = await cooperativeSort(candidates,
      (left, right) => left.baseEntry.path.split("/").length - right.baseEntry.path.split("/").length, this.work);
    const claimedSources: string[] = [];
    const deferredBaseKeys = new Set<string>();
    for (const { baseEntry, remoteEntry: matchedRemote } of orderedCandidates) {
      await this.work.step();
      const remoteEntry = matchedRemote!;
      const nid = baseEntry.snapshot.nid;
      const sourceKey = pathKey(baseEntry.path);
      const destinationKey = pathKey(remoteEntry.path);
      if (!nid || claimedSources.some((prefix) => sourceKey.startsWith(prefix))) continue;
      const localEntry = local.get(sourceKey);
      if (!localEntry || await this.destinationOccupied(local, sourceKey, destinationKey)) {
        if (this.direction === "receive-only" && local.get(destinationKey)?.path !== remoteEntry.path) {
          this.skipPath(baseEntry.path, "本地已单独删除或移动，暂不应用云端改名");
          this.skipPath(remoteEntry.path, "云端改名与本地变更冲突");
        } else if (this.direction === "receive-only" && localEntry) {
          this.skipPath(baseEntry.path, "本地改名位置已被占用，已保留原文件");
          this.skipPath(remoteEntry.path, "本地改名位置已被占用");
        }
        continue;
      }
      const localChanged = !await this.localTreeMatchesBase(baseEntry.path, local, base);
      if (localChanged && this.direction !== "two-way") {
        if (this.direction === "receive-only") {
          this.skipPath(baseEntry.path, "本地有独立修改，已保留云端改名前后的文件");
          this.skipPath(remoteEntry.path, "云端改名与本地修改冲突");
        }
        continue;
      }

      const task = this.enqueuePlan({
        id: crypto.randomUUID(), kind: "local-rename", path: baseEntry.path, nid,
        payload: { destination: remoteEntry.path, local: localEntry.snapshot, base: baseEntry.snapshot,
          remote: remoteEntry.snapshot, conflict: localChanged },
      });
      if (localChanged) {
        const destination = this.allocateConflictPath(task, local, remote);
        await this.relocateSnapshotTree(local, baseEntry.path, destination, true, task.id);
        await this.removeSnapshotTree(base, sourceKey);
        this.database.updateTaskPayload(task.id, { ...task.payload as object, conflictPlanned: true });
      } else {
        await this.relocateSnapshotTree(local, baseEntry.path, remoteEntry.path, true, task.id);
        for (const key of await this.relocateSnapshotTree(base, baseEntry.path, remoteEntry.path)) deferredBaseKeys.add(key);
      }
      claimedSources.push(`${sourceKey}/`);
    }
    return deferredBaseKeys;
  }

  private async localTreeMatchesBase(
    source: string,
    local: Map<string, PathSnapshot>,
    base: Map<string, PathSnapshot>,
  ): Promise<boolean> {
    const sourceKey = pathKey(source);
    const sourcePrefix = `${sourceKey}/`;
    for (const [key, candidate] of base) {
      await this.work.step();
      if (key !== sourceKey && !key.startsWith(sourcePrefix)) continue;
      const localEntry = local.get(key);
      if (!localEntry || !snapshotsEqual(candidate.snapshot, localEntry.snapshot)) return false;
    }
    for (const key of local.keys()) {
      await this.work.step();
      if ((key === sourceKey || key.startsWith(sourcePrefix)) && !base.has(key)) return false;
    }
    return true;
  }

  private async destinationOccupied(local: Map<string, PathSnapshot>, sourceKey: string, destinationKey: string): Promise<boolean> {
    if (sourceKey === destinationKey) return false;
    const sourcePrefix = `${sourceKey}/`;
    const destinationPrefix = `${destinationKey}/`;
    for (const key of local.keys()) {
      await this.work.step();
      if ((key === destinationKey || key.startsWith(destinationPrefix)) &&
          key !== sourceKey && !key.startsWith(sourcePrefix)) return true;
    }
    return false;
  }

  private async removeSnapshotTree(map: Map<string, PathSnapshot>, sourceKey: string): Promise<void> {
    const prefix = `${sourceKey}/`;
    for (const key of [...map.keys()]) {
      await this.work.step();
      if (key === sourceKey || key.startsWith(prefix)) map.delete(key);
    }
  }

  private async relocateSnapshotTree(map: Map<string, PathSnapshot>, source: string, destination: string, trackSource = false, derivedFrom?: string): Promise<string[]> {
    const sourceKey = pathKey(source);
    const prefix = `${sourceKey}/`;
    const entries: Array<[string, PathSnapshot]> = [];
    for (const entry of map) {
      await this.work.step();
      if (entry[0] === sourceKey || entry[0].startsWith(prefix)) entries.push(entry);
    }
    for (const [key] of entries) map.delete(key);
    const relocated: string[] = [];
    for (const [, entry] of entries) {
      await this.work.step();
      const suffix = entry.path.length === source.length ? "" : entry.path.slice(source.length);
      const path = `${destination}${suffix}`;
      const key = pathKey(path);
      map.set(key, { path, snapshot: entry.snapshot, sourcePath: entry.sourcePath ?? (trackSource ? entry.path : undefined), derivedFrom: derivedFrom ?? entry.derivedFrom });
      relocated.push(key);
    }
    return relocated;
  }

  private payload(task: SyncTask): PlannedChange {
    return task.payload as PlannedChange;
  }

  private canonicalLocalPath(path: string): string {
    return this.localPathAliases.get(pathKey(path)) ?? path;
  }

  /** Find the cached Obsidian object that represents a real path, including a
   * case-only alias left behind by a mobile filesystem refresh. Exact paths
   * win so a stale destination entry cannot be selected over the real entry.
   */
  private cachedLocalFile(path: string): TAbstractFile | null {
    const exact = this.vault.getAbstractFileByPath(path);
    if (exact) return exact;
    const getAllLoadedFiles = (this.vault as Vault & { getAllLoadedFiles?: () => TAbstractFile[] }).getAllLoadedFiles;
    return getAllLoadedFiles?.call(this.vault).find(file => pathKey(file.path) === pathKey(path)) ?? null;
  }

  private async renameLocal(task: SyncTask): Promise<void> {
    const payload = task.payload as LocalRenamePayload;
    const requestedSource = normalizeVaultPath(task.path);
    const requestedDestination = normalizeVaultPath(payload.destination);
    const source = this.canonicalLocalPath(requestedSource);
    // Keep the requested spelling for a case-only destination; it is the spelling
    // the user is trying to establish. Resolve other stale task paths to the one
    // real disk entry so a cached old TFile can never be renamed or deleted.
    const destination = pathKey(requestedSource) === pathKey(requestedDestination)
      ? requestedDestination : this.canonicalLocalPath(requestedDestination);
    const sourceFile = this.cachedLocalFile(source);
    const adapter = this.vault.adapter as typeof this.vault.adapter & { stat?: (path: string) => Promise<unknown> };
    const sourceExists = Boolean(sourceFile) || Boolean(await adapter.stat?.(source) ?? await adapter.exists(source, false));
    const destinationExists = Boolean(await adapter.stat?.(destination) ?? await adapter.exists(destination, false));
    if (!payload.conflict && source === destination && sourceExists) {
      this.database.moveBase(requestedSource, destination);
      if (payload.remote) this.database.putBase(destination, payload.remote);
      return;
    }
    if (payload.conflict && payload.basePath) {
      if (destinationExists && pathKey(source) !== pathKey(destination)) throw new Error(`Local rename destination already exists: ${destination}`);
      await this.preserveConflict(source, payload.local, task, destination);
      this.database.deleteBaseTree(payload.basePath);
      this.database.deleteBaseTree(source);
      return;
    }
    if (!sourceExists) {
      if (destinationExists && !payload.conflict) {
        this.database.moveBase(source, destination);
        if (payload.remote) this.database.putBase(destination, payload.remote);
        return;
      }
      throw new Error(`本地重命名源文件不存在: ${source}`);
    }
    const caseOnlyRename = source !== destination && pathKey(source) === pathKey(destination);
    if (destinationExists && !caseOnlyRename) throw new Error(`Local rename destination already exists: ${destination}`);
    this.database.suppress(source, "rename", undefined, Date.now() + 30_000);
    this.database.suppress(destination, "rename", undefined, Date.now() + 30_000);
    if (payload.conflict) {
      await this.preserveConflict(source, payload.local, task);
      this.database.deleteBaseTree(source);
      
      return;
    }
    this.suppressLocalRenameTree(source, destination);
    if (caseOnlyRename) await this.renameLocalCaseOnly(source, destination, sourceFile);
    else if (sourceFile) await this.vault.rename(sourceFile, destination);
    else await this.vault.adapter.rename(source, destination);
    this.localPathAliases.clear();
    this.database.moveBase(requestedSource, destination);
    if (payload.remote) this.database.putBase(destination, payload.remote);
    
  }

  private async renameLocalCaseOnly(
    source: string,
    destination: string,
    sourceFile: TAbstractFile | null,
  ): Promise<void> {
    const temporary = temporarySiblingPath(source, "rename");
    this.suppressLocalRenameTree(source, temporary);
    this.suppressLocalRenameTree(temporary, destination);
    this.suppressLocalRenameTree(temporary, source);
    this.database.suppress(temporary, "rename", undefined, Date.now() + 30_000);
    let preserved: string | undefined;

    // Use a short, distinct filesystem name first. This is required on
    // case-insensitive Android storage, where renaming directly from `foo` to
    // `FOO` may be treated as a no-op. When a cached object is available,
    // Vault.rename performs the move and updates Obsidian's cache together.
    try {
      if (sourceFile) {
        await this.vault.rename(sourceFile, temporary);

        // Android can leave both the old and new case spellings in the loaded
        // file cache even though the adapter has only one real entry. A direct
        // trash(alias) is insufficient because the alias has no real file
        // behind it. Instead, temporarily materialize each alias, move it
        // through Vault.rename so its cached path is updated, then trash the
        // now-real cleanup path. This makes cache cleanup work with adapters
        // that reject deleting a nonexistent path.
        const getAllLoadedFiles = (this.vault as Vault & { getAllLoadedFiles?: () => TAbstractFile[] }).getAllLoadedFiles;
        const aliases = (getAllLoadedFiles?.call(this.vault) ?? [])
          .filter(file => file !== sourceFile && this.isCaseRenameRoot(file.path, source, destination))
          .sort((left, right) => left.path.localeCompare(right.path));

        // Once the real entry has been moved to the short temporary path, every
        // case-only alias is a cache object with no corresponding disk entry.
        // Remove those objects from Obsidian's in-memory tree/index directly.
        // Calling Vault.delete/trash here is unsafe: those APIs delete a real
        // vault path and can emit another filesystem refresh on Android.
        const unresolvedAliases = aliases.filter(alias => !this.removeStaleCachedObject(alias));
        if (unresolvedAliases.length > 0) {
          // Older Obsidian builds may not expose the internal index shape. Keep
          // the previous materialize-and-delete fallback for those builds.
          preserved = temporarySiblingPath(source, "rename");
          await this.copyLocalTree(temporary, preserved);
          for (const alias of unresolvedAliases) {
            const aliasPath = alias.path;
            const cleanup = temporarySiblingPath(aliasPath, "rename");
            await this.vault.adapter.rename(temporary, aliasPath);
            await this.vault.rename(alias, cleanup);
            try {
              await this.vault.trash(alias, false);
            } catch {
              await this.vault.delete(alias, true);
            }
            await this.copyLocalTree(preserved, temporary);
          }
          await this.removeLocalTree(preserved);
        }
        await this.vault.rename(sourceFile, destination);
        await this.purgeCaseAliasCache(destination);
      } else {
        await this.vault.adapter.rename(source, temporary);
        await this.vault.adapter.rename(temporary, destination);
      }
    } catch (error) {
      // Best-effort rollback keeps a failed retry from losing the local file.
      if (preserved) {
        try {
          if (!await this.vault.adapter.stat(temporary)) await this.copyLocalTree(preserved, temporary);
        } catch { /* the original error is more useful to the retry */ }
      }
      if (sourceFile && sourceFile.path === temporary) {
        await this.vault.rename(sourceFile, source).catch(async () => {
          await this.vault.adapter.rename(temporary, source).catch(() => undefined);
        });
      } else {
        await this.vault.adapter.rename(temporary, source).catch(() => undefined);
      }
      if (preserved) await this.removeLocalTree(preserved).catch(() => undefined);
      throw error;
    }
    await this.verifyCaseOnlyRename(source, destination);
  }

  /**
   * Keep one real copy while a stale cached alias is materialized and removed.
   * Android's case-insensitive storage has only one directory entry, so moving
   * the real file to an alias spelling temporarily consumes the only copy.
   */
  private async copyLocalTree(source: string, destination: string): Promise<void> {
    const sourceStat = await this.vault.adapter.stat(source);
    if (!sourceStat) throw new Error(`无法复制本地路径: ${source}`);
    if (sourceStat.type === "folder") {
      await this.vault.adapter.mkdir(destination);
      const listed = await this.vault.adapter.list(source);
      for (const folder of listed.folders) {
        const name = folder.slice(source.length).replace(/^\//, "");
        await this.copyLocalTree(`${source}/${name}`, `${destination}/${name}`);
      }
      for (const file of listed.files) {
        const name = file.slice(source.length).replace(/^\//, "");
        await this.copyLocalTree(`${source}/${name}`, `${destination}/${name}`);
      }
      return;
    }
    const data = await this.vault.adapter.readBinary(source);
    await this.vault.adapter.writeBinary(destination, data, { mtime: sourceStat.mtime });
  }

  private async removeLocalTree(path: string): Promise<void> {
    const stat = await this.vault.adapter.stat(path);
    if (!stat) return;
    if (stat.type === "folder") await this.vault.adapter.rmdir(path, true);
    else await this.vault.adapter.remove(path);
  }

  /**
   * Remove one cache-only TFile/TFolder without touching the adapter. The
   * public Vault API has no cache deletion method, but Obsidian's loaded file
   * objects are linked from their parent's children array and (in current
   * desktop/mobile builds) from Vault.fileMap. We only remove the exact object
   * identity, so a real object at the destination cannot be removed by mistake.
   */
  private removeStaleCachedObject(file: TAbstractFile): boolean {
    let removed = false;
    const parent = file.parent as (TFolder & { children?: TAbstractFile[] }) | null;
    if (parent && Array.isArray(parent.children)) {
      for (let index = parent.children.length - 1; index >= 0; index--) {
        if (parent.children[index] === file) {
          parent.children.splice(index, 1);
          removed = true;
        }
      }
    }

    const vaultInternals = this.vault as Vault & {
      fileMap?: Map<unknown, unknown> | Record<string, unknown>;
    };
    const fileMap = vaultInternals.fileMap;
    if (fileMap instanceof Map) {
      for (const [key, value] of fileMap) {
        if (value === file) {
          fileMap.delete(key);
          removed = true;
        }
      }
    } else if (fileMap && typeof fileMap === "object") {
      for (const key of Object.keys(fileMap)) {
        if (fileMap[key] === file) {
          delete fileMap[key];
          removed = true;
        }
      }
    }
    return removed;
  }

  /**
   * Remove stale case aliases below a renamed file or folder after the real
   * directory entry has been committed. This handles aliases in descendants
   * that Android/Obsidian may keep after a folder rename.
   */
  private async purgeCaseAliasCache(destination: string): Promise<void> {
    const adapter = this.vault.adapter as typeof this.vault.adapter & {
      list?: (path: string) => Promise<{ files: string[]; folders: string[] }>;
    };
    const getAllLoadedFiles = (this.vault as Vault & { getAllLoadedFiles?: () => TAbstractFile[] }).getAllLoadedFiles;
    if (typeof adapter.list !== "function" || !getAllLoadedFiles) return;

    const actualPaths = new Map<string, string>();
    const visit = async (path: string): Promise<void> => {
      const stat = await adapter.stat(path);
      if (!stat) return;
      actualPaths.set(pathKey(path), path);
      if (stat.type !== "folder") return;
      const children = await adapter.list(path);
      for (const child of [...children.folders, ...children.files]) await visit(child);
    };
    await visit(destination);

    const prefix = `${pathKey(destination)}/`;
    for (const file of [...getAllLoadedFiles.call(this.vault)]) {
      const key = pathKey(file.path);
      if (key !== pathKey(destination) && !key.startsWith(prefix)) continue;
      const actual = actualPaths.get(key);
      if (actual && actual !== file.path) this.removeStaleCachedObject(file);
    }
  }

  private isCaseRenameRoot(path: string, source: string, destination: string): boolean {
    const fileKey = pathKey(path);
    return fileKey === pathKey(source) || fileKey === pathKey(destination);
  }

  /** Confirm a case-only rename against exact directory entries, not stat aliases.
   * On case-insensitive filesystems stat(source) can still succeed after source
   * has disappeared because it resolves to destination. The directory listing
   * is the only check that distinguishes the two spellings.
   */
  private async verifyCaseOnlyRename(source: string, destination: string): Promise<void> {
    const adapter = this.vault.adapter as typeof this.vault.adapter & {
      list?: (path: string) => Promise<{ files: string[]; folders: string[] }>;
    };
    if (typeof adapter.list !== "function") {
      throw new Error(`大小写改名后无法确认本地文件状态：${destination}`);
    }
    const parent = parentVaultPath(destination);
    const listed = await this.work.waitFor(() => adapter.list!(parent));
    const entries = [...listed.files, ...listed.folders].map(path => path.replaceAll("\\", "/"));
    const matching = entries.filter(path => pathKey(path) === pathKey(destination));
    if (matching.length !== 1 || matching[0] !== destination || entries.includes(source)) {
      throw new Error(`大小写改名后无法确认本地文件状态：${source} → ${destination}`);
    }
  }

  private async prepareRemoteReplacement(task: SyncTask): Promise<void> {
    const change = this.payload(task);
    if (!change.local || !change.remote || change.local.kind === change.remote.kind) return;
    await this.checkRemoteTarget(task, true);
    if (change.local.kind === "file") {
      const current = await readLocal(task.path, () => this.readSnapshot(task.path, false));
      if (!snapshotsEqual(current, change.local)) throw new StaleTaskError("替换前本地文件内容已变化");
    } else if ((await this.vault.adapter.stat(task.path))?.type !== "folder") {
      throw new StaleTaskError("替换前本地目录已变化");
    }
    this.throwIfCancelled();
    const fname = this.remoteNodePath(task.path, change.remote.kind === "directory");
    await this.api.call("File.syncRecycle", { fname, owner_qid: this.settings().ownerQid });
    // Do not recycle again on a retry. The target must now be absent until
    // creation succeeds. A subsequent scan will reconcile interrupted writes.
    change.replacingRemote = true;
    change.remote = undefined;
    this.database.updateTaskPlan(task.id, undefined, change);
    await this.checkpoint();
    this.throwIfCancelled();
  }

  private async commitRemoteReplacement(task: SyncTask, nid?: string): Promise<void> {
    const local = this.payload(task).local!;
    const node = await this.remoteVerification?.replacement(task.path, local.kind, nid, local.hash);
    if (!node) throw new StaleTaskError("替换后云端对象类型或内容不符，正在重新检测");
    this.database.transaction(() => {
      this.database.deleteBaseTree(task.path);
      this.database.putBase(task.path, remoteSnapshot(node));
    });
  }

  private async createRemoteDirectory(task: SyncTask): Promise<void> {
    await this.prepareRemoteReplacement(task);
    if (this.payload(task).replacingRemote) await this.checkRemoteTarget(task);
    const path = `${joinRemotePath(this.settings().remoteRoot, task.path).replace(/\/+$/, "")}/`;
    let response: Record<string, unknown> | undefined;
    try {
      response = await this.api.call("File.mkdir", { fname: path });
    } catch (error) {
      if (!isAlreadyExistingRemoteNodeError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        if (/父节点不存在|parent.*(?:not exist|not found)/i.test(message)) {
          // Repair only children of an existing binding, never recreate a deleted root.
          await this.api.call("File.getList", { path: this.settings().remoteRoot, page: 1, page_size: 1 });
          await this.ensureRemoteMoveDestination(task.path, true);
          response = await this.api.call("File.mkdir", { fname: path });
        } else throw error;
      }
    }
    if (this.payload(task).replacingRemote) {
      return this.commitRemoteReplacement(task, String(response?.nid ?? response?.id ?? "") || undefined);
    }
    const nid = String(response?.nid ?? response?.id ?? "") || this.database.getBase(task.path)?.nid;
    this.database.putBase(task.path, { ...this.payload(task).local!, ...(nid ? { nid } : {}) });
  }

  private async recycleRemote(task: SyncTask): Promise<void> {
    const payload = this.payload(task);
    const indexedNode = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
    const kind = payload.remote?.kind ?? (indexedNode ? indexedNode.isDir ? "directory" : "file" : undefined)
      ?? payload.base?.kind;
    const joinedPath = joinRemotePath(this.settings().remoteRoot, task.path).replace(/\/+$/, "");
    const remotePath = kind === "directory" ? `${joinedPath}/` : joinedPath;
    
    try {
      await this.api.call("File.syncRecycle", { fname: remotePath, owner_qid: this.settings().ownerQid });
    } catch (error) {
      if (!isAlreadyDeletedRemoteError(error)) throw error;
      if (task.nid && this.database.getRemoteNode(task.nid)) throw error;
      
    }
    const currentCursor = this.database.getCursor(this.accountKey);
    this.database.updateTaskPayload(task.id, {
      ...payload,
      recycledAtRemoteVersion: currentCursor?.remoteVersion,
      recycledAtNodeVersion: indexedNode?.version,
    });
    if (kind === "directory") this.database.deleteBaseTree(task.path);
    else this.database.deleteBase(task.path);
  }

  /** Whether a rename/move task addresses a remote directory (OpenAPI needs a trailing "/" for those). */
  private isRemoteDirectoryTask(task: SyncTask): boolean {
    const indexed = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
    if (indexed) return indexed.isDir;
    const payload = task.payload as { base?: SyncSnapshot; remote?: SyncSnapshot };
    return (payload.remote?.kind ?? payload.base?.kind) === "directory";
  }

  /** OpenAPI node address: directories must end with "/", files must not. */
  private remoteNodePath(vaultPath: string, directory: boolean): string {
    const joined = joinRemotePath(this.settings().remoteRoot, vaultPath).replace(/\/+$/, "");
    return directory ? `${joined}/` : joined;
  }

  private remoteNodeName(vaultPath: string, directory: boolean): string {
    const name = vaultPath.split("/").at(-1)!;
    return directory ? `${name}/` : name;
  }

  private async renameRemote(task: SyncTask): Promise<void> {
    const payload = task.payload as { destination: string };
    const source = joinRemotePath(this.settings().remoteRoot, task.path);
    const destination = joinRemotePath(this.settings().remoteRoot, payload.destination);
    const directory = this.isRemoteDirectoryTask(task);
    // Shared Android storage may report a successful case-only user rename while
    // keeping the old directory spelling. Commit it through a distinct temp name.
    if (this.direction === "two-way" && task.path !== payload.destination && pathKey(task.path) === pathKey(payload.destination)) {
      const actual = this.canonicalLocalPath(payload.destination);
      if (actual !== payload.destination && await this.vault.adapter.stat(actual)) {
        await this.renameLocalCaseOnly(actual, payload.destination, this.cachedLocalFile(actual));
        this.localPathAliases.clear();
      }
    }
    await this.renameRequest(task, () => this.api.call("File.rename", {
      src_name: this.remoteNodePath(task.path, directory), new_name: this.remoteNodeName(payload.destination, directory) }));
    this.database.moveRemoteNodes(source, destination);
    this.database.moveBase(task.path, payload.destination);
  }

  private async moveRemote(task: SyncTask): Promise<void> {
    const payload = task.payload as RemoteRenamePayload;
    const indexedBefore = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
    const actualVaultSource = indexedBefore?.path ? remoteToVaultPath(this.settings().remoteRoot, indexedBefore.path) : task.path;
    const source = joinRemotePath(this.settings().remoteRoot, actualVaultSource);
    const destination = joinRemotePath(this.settings().remoteRoot, payload.destination);
    if (indexedBefore && pathKey(actualVaultSource) === pathKey(payload.destination)) {
      this.database.moveBase(task.path, payload.destination);
      return;
    }
    const destinationDirectory = await this.ensureRemoteMoveDestination(payload.destination);
    const parent = parentVaultPath(payload.destination);
    const intermediate = normalizeVaultPath(`${parent ? `${parent}/` : ""}${actualVaultSource.split("/").at(-1)}`);
    const intermediateRemote = joinRemotePath(this.settings().remoteRoot, intermediate);
    // Persist the intermediate endpoint before sending either request so a retry
    // can distinguish a partially completed move from an independent remote rename.
    payload.intermediatePath = intermediate;
    this.database.updateTaskPayload(task.id, payload);
    await this.checkpoint();
    const indexed = task.nid ? this.database.getRemoteNode(task.nid) : undefined;
    const directory = this.isRemoteDirectoryTask(task);
    if (indexed?.path !== intermediateRemote) {
      await this.renameRequest(task, () => this.api.call("File.move", {
        src_name: this.remoteNodePath(actualVaultSource, directory), new_name: destinationDirectory }));
      this.database.moveRemoteNodes(source, intermediateRemote);
      await this.checkpoint();
    }
    if (intermediate !== payload.destination) {
      await this.renameRequest(task, () => this.api.call("File.rename", {
        src_name: this.remoteNodePath(intermediate, directory), new_name: this.remoteNodeName(payload.destination, directory) }));
      this.database.moveRemoteNodes(intermediateRemote, destination);
    }
    this.database.moveBase(task.path, payload.destination);
  }

  private async renameRequest(task: SyncTask, execute: () => Promise<unknown>): Promise<void> {
    try { await execute(); }
    catch (error) {
      // Another device may have renamed the same object. Route the new plan
      // through the caller's preview and quota checks before any local change.
      if (!isAlreadyDeletedRemoteError(error)) throw error;
      const indexer = new RemoteIndexer(this.api, this.database, this.accountKey, DEFAULT_REMOTE_PAGE_SIZE, {
        remoteRoot: this.settings().remoteRoot, check: () => this.throwIfCancelled(), work: this.work,
      });
      await indexer.rebuild();
      const node = task.nid && this.database.getRemoteNode(task.nid);
      if (node) {
        const path = remoteToVaultPath(this.settings().remoteRoot, node.path);
        if (path === task.path || path === (task.payload as RemoteRenamePayload).intermediatePath) throw error;
      }
      throw new StaleTaskError(`云端改名源已变化，正在重新检测：${task.path}`);
    }
  }

  private async ensureRemoteMoveDestination(destination: string, force = false): Promise<string> {
    const parent = parentVaultPath(destination);
    const root = this.settings().remoteRoot;
    if (!parent) return joinRemotePath(root, "");

    const segments = parent.split("/");
    let current = "";
    for (const segment of segments) {
      this.throwIfCancelled();
      current = current ? `${current}/${segment}` : segment;
      const remotePath = joinRemotePath(root, current).replace(/\/+$/, "");
      if (!force && this.database.hasRemoteDirectory(remotePath)) continue;
      try {
        await this.api.call("File.mkdir", { fname: `${remotePath}/` });
        this.throwIfCancelled();
      } catch (error) {
        if (!isAlreadyExistingRemoteNodeError(error)) throw error;
      }
    }
    return `${joinRemotePath(root, parent).replace(/\/+$/, "")}/`;
  }

  private async upload(task: SyncTask): Promise<void> {
    const file = this.vault.getFileByPath(task.path);
    const stat = await readLocal(task.path, () => this.vault.adapter.stat(task.path));
    if (!stat || stat.type !== "file") throw new StaleTaskError(`Local file disappeared: ${task.path}`);
    if (this.excludeSize(task.path, stat.size, "local")) throw new TaskSkippedError("上传文件大小不在同步范围内");
    const before = { size: stat.size, mtime: stat.mtime };
    this.transfers.queue(task.id, "upload", task.path, stat.size);
    this.transfers.start(task.id);
    this.publishTransfers();
    const source = await readLocal(task.path, () => openDesktopSource(this.vault.adapter, task.path));
    if (source && this.excludeSize(task.path, source.size, "local")) {
      await source.close();
      this.transfers.remove(task.id);
      throw new TaskSkippedError("上传文件大小已变化，不在同步范围内");
    }
    const bytes = source ? undefined : new Uint8Array(await readLocal(task.path,
      () => file ? this.vault.readBinary(file) : this.vault.adapter.readBinary(task.path)));
    if (source && source.size !== stat.size) this.transfers.updatePreparing(task.id, 0, source.size);
    try {
      await this.prepareRemoteReplacement(task);
      const response = await this.uploader.upload({ path: joinRemotePath(this.settings().remoteRoot, task.path), data: bytes, source,
        ctime: stat.ctime, mtime: stat.mtime, transferId: task.id,
        expectedHash: this.payload(task).local?.hash,
        beforeCommit: () => this.checkRemoteTarget(task),
        check: () => this.throwIfCancelled(),
        signal: this.cancellation?.signal,
        onHashProgress: completed => {
          this.transfers.updatePreparing(task.id, completed, source?.size ?? bytes!.byteLength);
          this.publishTransfers();
          this.progress("hash", `正在校验上传文件：${formatDisplayPath(task.path)}（${completed}/${stat.size} 字节）`);
        },
        onProgress: (completed, total) => this.updateTransfer(task.id, completed, total) });
      // Same source as `before` (the filesystem); Obsidian's cached stat can differ by a few ms on mobile.
      const current = await readLocal(task.path, () => this.vault.adapter.stat(task.path));
      if (!current || current.type !== "file" ||
        current.size !== before.size || current.mtime !== before.mtime) {
        throw new StaleTaskError(`文件在同步过程中被编辑，已重新规划：${task.path}`);
      }
      const snapshot = this.payload(task).local!;
      snapshot.nid = (String(response.nid ?? response.id ?? "") || snapshot.nid
        || this.payload(task).remote?.nid || this.payload(task).base?.nid || this.database.getBase(task.path)?.nid);
      if (this.payload(task).replacingRemote) await this.commitRemoteReplacement(task, String(response.nid ?? response.id ?? "") || undefined);
      else this.database.putBase(task.path, snapshot);
      if (snapshot.hash && mayStoreMergeBase(task.path, snapshot.size)) {
        if (bytes) this.database.putBaseContent(task.path, snapshot.hash, bytes);
        else await this.captureLocalTextBase(task.path, snapshot.hash);
      }
      this.transfers.complete(task.id);
      this.publishTransfers();
    } catch (error) {
      this.failTransfer(task.id, error);
      throw error;
    } finally { await source?.close(); }
  }

  private async readLocalBytes(path: string): Promise<Uint8Array | undefined> {
    const lookup = (this.vault as Vault & { getFileByPath?: (path: string) => TFile | null }).getFileByPath;
    const file = lookup?.call(this.vault, path);
    if (file) return new Uint8Array(await this.vault.readBinary(file));
    const adapter = this.vault.adapter as Vault["adapter"] & { readBinary?: (path: string) => Promise<ArrayBuffer> };
    if (typeof adapter.readBinary !== "function") return undefined;
    return new Uint8Array(await adapter.readBinary(path));
  }

  /** Use exactly the conditional upload the user reviewed. If merging fails,
   * hand the verified cloud bytes to the normal conflict-copy path. */
  private async resolveConflictTask(task: SyncTask, payload: PlannedChange): Promise<true | Uint8Array | undefined> {
    const uploadId = this.approvedMerges.get(task.id);
    if (!payload.mayMerge || !uploadId || this.direction !== "two-way" || !payload.base?.hash ||
      payload.local?.kind !== "file" || payload.remote?.kind !== "file") return;
    const copyBytes = payload.local.size;
    const base = this.database.getBaseContent(task.path, payload.base.hash);
    if (!base) { this.reserveMerge?.(uploadId, copyBytes); return; }
    const local = await readLocal(task.path, () => this.readLocalBytes(task.path));
    if (!local) { this.reserveMerge?.(uploadId, copyBytes); return; }
    const checkLocal = async () => {
      this.throwIfCancelled();
      const now = await readLocal(task.path, () => this.readSnapshot(task.path, false));
      if (!snapshotsEqual(now, payload.local)) throw new StaleTaskError("合并前本地文件发生变化");
    };
    if ((await cloudFileHashes(local)).fileHash.toLowerCase() !== payload.local.hash?.toLowerCase()) {
      throw new StaleTaskError("合并前本地文件发生变化");
    }
    this.transfers.start(task.id);
    const remote = await this.downloader.download({
      path: joinRemotePath(this.settings().remoteRoot, task.path), nid: task.nid,
      check: () => this.throwIfCancelled(), signal: this.cancellation?.signal,
      onProgress: (done, total) => this.updateTransfer(task.id, done, total),
      validateSize: size => {
        if (this.excludeSize(task.path, size, "remote")) throw new TaskSkippedError("云端文件大小不在同步范围内");
        if (size !== payload.remote!.size) throw new StaleTaskError("合并前云端文件发生变化");
      },
    });
    if (payload.remote.hash && (await cloudFileHashes(remote)).fileHash.toLowerCase() !== payload.remote.hash.toLowerCase()) {
      throw new StaleTaskError("合并前云端文件发生变化");
    }
    const merged = mergeText({ base, local, remote });
    if (merged.kind === "unsupported" || (merged.kind === "conflict" && payload.resolution !== "merge-with-markers")) {
      this.reserveMerge?.(uploadId, copyBytes);
      return remote;
    }
    this.reserveMerge?.(uploadId, Math.max(0, merged.bytes.length - payload.remote.size));
    const hash = (await cloudFileHashes(merged.bytes)).fileHash;
    const mtime = Date.now();
    await this.atomicWrite(task.path, merged.bytes, mtime, checkLocal);
    const snapshot: SyncSnapshot = { kind: "file", size: merged.bytes.length, mtime, hash, nid: payload.remote.nid };
    this.database.updateTaskPlan(uploadId, payload.remote.nid, {
      local: snapshot, remote: payload.remote, base: payload.base, derivedFrom: task.id,
    }, task.path);
    this.transfers.remove(uploadId);
    this.transfers.queue(uploadId, "upload", task.path, merged.bytes.length);
    this.transfers.complete(task.id);
    this.publishTransfers();
    return true;
  }

  private async captureLocalTextBase(path: string, hash: string): Promise<void> {
    // A file re-opened after scanning or a streaming transfer may already
    // contain a subsequent edit. Never associate it with the previous hash.
    const bytes = await readLocal(path, () => this.readLocalBytes(path)).catch(error => {
      if (error instanceof StaleTaskError) return undefined;
      throw error;
    });
    if (bytes && mayStoreMergeBase(path, bytes.length) && (await cloudFileHashes(bytes)).fileHash.toLowerCase() === hash.toLowerCase()) {
      this.database.putBaseContent(path, hash, bytes);
    }
  }

  private async download(task: SyncTask, saveSession?: () => Promise<void>): Promise<void> {
    const payload = this.payload(task);
    const before = await readLocal(task.path, () => this.vault.adapter.stat(task.path));
    if (payload.local?.kind === "file" && ((!before && !payload.conflict) || (before &&
      (before.type !== "file" || before.size !== payload.local.size || before.mtime !== payload.local.mtime)))) {
      throw new StaleTaskError(`文件在同步过程中被编辑，已重新规划：${task.path}`);
    }
    if (payload.local?.kind === "directory" && before?.type !== "folder" && !payload.conflict) {
      throw new StaleTaskError("本地目录已被移动或替换");
    }
    if (!payload.local && !payload.conflict && before && (before.type !== "folder" || payload.remote?.kind !== "directory")) {
      throw new StaleTaskError(`文件在同步过程中被创建，已重新规划：${task.path}`);
    }
    const checkContent = async () => {
      if (payload.local?.kind !== "file" || !payload.local.hash) return;
      const current = await readLocal(task.path, () => this.readSnapshot(task.path, false));
      if (!snapshotsEqual(payload.local, current)) throw new StaleTaskError(`写入前本地文件内容发生变化：${task.path}`);
      this.throwIfCancelled();
    };
    const merged = await this.resolveConflictTask(task, payload);
    if (merged === true) return;
    const existing = this.vault.getAbstractFileByPath(task.path);
    const existsInAdapter = Boolean(before);
    if (payload.remoteDeleted) {
      await checkContent();
      if (existsInAdapter && payload.conflict) await this.preserveConflict(task.path, payload.local, task);
      else if (payload.local?.kind === "directory") {
        if (before?.type !== "folder") throw new StaleTaskError("目录类型已变化，已保留本地内容");
        const listed = await this.vault.adapter.list(task.path);
        if (listed.files.length || listed.folders.length) {
          this.skipPath(task.path, "目录中还有文件，已保留目录");
          throw new TaskSkippedError("目录已变化");
        }
        try {
          await removeEmptyLocalDirectory(this.vault.adapter, task.path, () => this.throwIfCancelled());
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOTDIR" && code !== "ENOENT") throw error;
          this.skipPath(task.path, "删除前目录发生变化，本轮已跳过");
          throw new TaskSkippedError("目录已变化");
        }
      } else if (existsInAdapter && existing instanceof TFile) await this.vault.trash(existing, false);
      else if (existsInAdapter) await this.vault.adapter.trashLocal(task.path);
      this.database.deleteBase(task.path);
      return;
    }
    if (payload.remote?.kind === "directory") {
      await checkContent();
      if (existsInAdapter && payload.conflict) await this.preserveConflict(task.path, payload.local, task);
      if (existsInAdapter && !payload.conflict && before?.type === "file") {
        await this.checkRemoteTarget(task);
        const temporary = temporarySiblingPath(task.path, "part");
        await this.vault.adapter.mkdir(temporary);
        try { await this.commitReplacement(task.path, temporary, "folder", checkContent); }
        finally {
          if (await this.vault.adapter.exists(temporary, false)) await removeEmptyLocalDirectory(this.vault.adapter, temporary);
        }
      } else if (!existsInAdapter || payload.conflict) await this.createLocalDirectory(task.path);
      if ((await this.vault.adapter.stat(task.path))?.type !== "folder") throw new StaleTaskError("本地目录尚未创建");
      this.database.putBase(task.path, payload.remote);
      return;
    }
    this.transfers.queue(task.id, "download", task.path, payload.remote?.size ?? 0);
    this.transfers.start(task.id);
    this.publishTransfers();
    const checkTarget = async () => {
      this.throwIfCancelled();
      const after = await readLocal(task.path, () => this.vault.adapter.stat(task.path));
      if (Boolean(before) !== Boolean(after) || (before && after &&
        (before.type !== after.type || before.size !== after.size || before.mtime !== after.mtime || before.ctime !== after.ctime))) {
        throw new StaleTaskError(`文件在同步过程中被编辑，已重新规划：${task.path}`);
      }
      await checkContent();
    };
    const checkCommit = async () => {
      if (!payload.conflict) return checkTarget();
      this.throwIfCancelled();
      if (await this.vault.adapter.exists(task.path, false)) throw new StaleTaskError(`文件在同步过程中被创建，已重新规划：${task.path}`);
    };
    let temporary: string | undefined;
    let downloadedHash = payload.remote?.hash;
    const cache = new DownloadCache(this.vault.adapter, this.database, this.accountKey, task.id, this.checkpoint, saveSession);
    let sink: Awaited<ReturnType<typeof openDesktopSink>>;
    try {
      await this.ensureFolder(task.path);
      temporary = temporarySiblingPath(task.path, "part");
      if (!merged) sink = await openDesktopSink(this.vault.adapter, temporary);
      const input = { path: joinRemotePath(this.settings().remoteRoot, task.path), nid: task.nid,
        resume: cache,
        onMetadata: (metadata: { hash: string; size: number }) => {
          if (payload.remote?.hash && metadata.hash.toLowerCase() !== payload.remote.hash.toLowerCase()) {
            throw new StaleTaskError("下载内容版本在检测后发生变化");
          }
          downloadedHash = metadata.hash;
        },
        check: () => this.throwIfCancelled(),
        validateSize: (size: number) => {
          if (this.excludeSize(task.path, size, "remote")) throw new TaskSkippedError("云端文件大小不在同步范围内");
          if (payload.remote && size !== payload.remote.size) throw new StaleTaskError("云端文件在检测后已变化，请重新检测");
        },
        onStage: (stage: "download" | "verify") => {
          this.transfers.stage(task.id, stage === "verify" ? "verifying" : "transferring");
          this.publishTransfers();
          this.progress(stage, `${stage === "verify" ? "正在校验下载文件" : "正在下载"}：${formatDisplayPath(task.path)}`);
        },
        onProgress: (completed: number, total: number) => this.updateTransfer(task.id, completed, total),
        signal: this.cancellation?.signal };
      let bytes: Uint8Array | undefined;
      if (sink) await this.downloader.downloadTo(input, sink);
      else bytes = merged ?? await this.downloader.download(input);
      this.transfers.stage(task.id, "saving");
      this.publishTransfers();
      this.progress("save", `正在保存文件：${formatDisplayPath(task.path)}`);
      const mtime = mtimeMilliseconds(payload.remote?.mtime);
      if (sink) await sink.close(mtime);
      else await this.vault.adapter.writeBinary(temporary, bytesBuffer(bytes!), { mtime });
      // Keep the original in place until the verified temporary file is ready
      // on both mobile and desktop, including conflict-copy downloads.
      if (existsInAdapter && payload.conflict) {
        await checkTarget();
        await this.preserveConflict(task.path, payload.local, task);
      }
      if (payload.local?.kind === "directory" && !payload.conflict) {
        await this.checkRemoteTarget(task);
        await this.commitReplacement(task.path, temporary, "file", checkCommit);
        this.database.deleteBaseTree(task.path);
      } else await this.commitTemporary(task.path, temporary, checkCommit);
      temporary = undefined;
      if (payload.remote) {
        const snapshot = { ...payload.remote, hash: downloadedHash };
        this.database.putBase(task.path, snapshot);
        if (snapshot.kind === "file" && snapshot.hash && mayStoreMergeBase(task.path, snapshot.size)) {
          if (bytes) this.database.putBaseContent(task.path, snapshot.hash, bytes);
          else await this.captureLocalTextBase(task.path, snapshot.hash);
        }
      }
      await cache.clearBeforeTaskCheckpoint();
      this.transfers.complete(task.id);
      this.publishTransfers();
    } catch (error) {
      if (error instanceof TaskSkippedError) { this.transfers.remove(task.id); this.publishTransfers(true); }
      else this.failTransfer(task.id, error);
      throw error;
    } finally {
      try { await sink?.close(); }
      finally {
        if (temporary && await this.vault.adapter.exists(temporary, false)) await this.vault.adapter.remove(temporary);
      }
    }
  }

  private async queueTransferProgress(selected: ReadonlySet<string>): Promise<void> {
    for (const task of this.database.listTransferTasks()) {
      if (!selected.has(task.id)) continue;
      await this.work.step();
      const payload = this.payload(task);
      if (task.kind === "upload" && payload.local?.kind !== "directory") {
        this.transfers.queue(task.id, "upload", task.path, payload.local?.size ?? 0);
      } else if (task.kind === "download" && !payload.remoteDeleted && payload.remote?.kind !== "directory") {
        this.transfers.queue(task.id, "download", task.path, payload.remote?.size ?? 0);
      }
      if (task.state === "failed") this.transfers.fail(task.id, task.lastError ?? "传输失败");
    }
    this.publishTransfers();
  }

  private updateTransfer(id: string, completed: number, total: number): void {
    this.transfers.update(id, completed, total);
    this.publishTransfers();
  }

  private failTransfer(id: string, error: unknown): void {
    // The runner decides whether an error is terminal. Interruption/retry is waiting work.
    this.transfers.suspend(id);
    this.publishTransfers();
  }

  private publishTransfers(immediate = false): void {
    if (!immediate && Date.now() - this.lastTransferReport < 200) {
      this.progressTimer ??= window.setTimeout(() => { this.progressTimer = undefined; this.publishTransfers(true); }, 200);
      return;
    }
    if (this.progressTimer) { window.clearTimeout(this.progressTimer); this.progressTimer = undefined; }
    this.lastTransferReport = Date.now();
    this.reportTransfers(this.transfers.snapshot());
  }

  private throwIfCancelled(): void {
    if (this.cancelled) throw new SyncCancelledError(this.stopReason);
    if (this.cloudIdentityUnavailable) throw this.cloudIdentityUnavailable;
  }

  private async ensureFolder(path: string): Promise<void> {
    const segments = path.split("/");
    segments.pop();
    let current = "";
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      if (!await this.vault.adapter.exists(current, false)) {
        if (current.startsWith(".obsidian")) await this.vault.adapter.mkdir(current);
        else await this.vault.createFolder(current);
      }
    }
  }

  private async createLocalDirectory(path: string): Promise<void> {
    await this.ensureFolder(`${path}/child`);
    if (await this.vault.adapter.exists(path, false)) return;
    if (path.startsWith(".obsidian")) await this.vault.adapter.mkdir(path);
    else await this.vault.createFolder(path);
  }

  private suppressLocalRenameTree(source: string, destination: string): void {
    this.localRenameScopes = this.localRenameScopes.filter(scope => scope.expires > Date.now());
    this.localRenameScopes.push({ source, destination, expires: Date.now() + 30_000 });
  }

  /** Check the entire physical tree, including filtered children, before moving its root. */
  private async preflightConflictTree(source: string, destination: string, kind: "file" | "directory"): Promise<void> {
    const pending = [{ path: source, directory: kind === "directory" }];
    while (pending.length) {
      this.throwIfCancelled();
      await this.work.step();
      const entry = pending.pop()!;
      const target = `${destination}${entry.path.slice(source.length)}`;
      validateTaskPath(target);
      // Let the adapter surface full-path limits for this device as well as segment validation.
      let occupied: boolean;
      try { occupied = Boolean(await this.vault.adapter.stat(target)); }
      catch (error) {
        throw new Error(`冲突副本目标路径不可用，已保留原内容：${target}（${error instanceof Error ? error.message : String(error)}）`);
      }
      if (occupied) throw new Error(`冲突副本目标已被占用，已保留原内容：${target}`);
      if (!entry.directory) continue;
      const children = await this.vault.adapter.list(entry.path);
      for (const [paths, directory] of [[children.folders, true], [children.files, false]] as const) {
        for (const path of paths) {
          if (!path.startsWith(`${entry.path}/`)) throw new Error(`无法检查冲突文件夹中的路径：${path}`);
          pending.push({ path, directory });
        }
      }
    }
  }

  private async preserveConflict(path: string, snapshot?: SyncSnapshot, renameTask?: SyncTask, originalPath = path): Promise<void> {
    const actualPath = this.canonicalLocalPath(path);
    const file = this.vault.getAbstractFileByPath(actualPath);
    const exists = Boolean(await this.vault.adapter.stat(actualPath));
    const payload = renameTask?.payload as LocalRenamePayload | undefined;
    if (payload?.conflictPath) payload.conflictPath = normalizeVaultPath(payload.conflictPath);
    let metadata = payload?.conflictMetadata;
    const finish = (destination: string) => {
      this.database.recordConflict(originalPath, destination, metadata);
      if (snapshot && !(renameTask?.payload as { conflictPlanned?: boolean } | undefined)?.conflictPlanned) this.database.enqueue({ id: crypto.randomUUID(),
        kind: snapshot.kind === "directory" ? "mkdir" : "upload", path: destination,
        payload: { local: { ...snapshot, nid: undefined } } });
    };
    if (!exists) {
      if (!payload?.conflictPath || !await this.vault.adapter.exists(payload.conflictPath, false)) {
        if (renameTask) throw new Error(`本地冲突源文件不存在: ${actualPath}`);
        return;
      }
      finish(payload.conflictPath);
      return;
    }
    const at = new Date();
    const deviceName = this.settings().deviceName;
    const kind = snapshot?.kind ?? ((file instanceof TFolder || (await this.vault.adapter.stat(actualPath))?.type === "folder") ? "directory" : "file");
    for (let sequence = 0; sequence < 10_000; sequence++) {
      const name = payload?.conflictPath ? undefined : buildConflictName(path, deviceName, at, sequence, kind);
      const destination = payload?.conflictPath ?? name!.path;
      if (!await this.vault.adapter.exists(destination, false)) {
        if (name) metadata = { sourcePath: actualPath, kind, deviceName, namedAt: at.getTime(), nameShortened: name.nameShortened };
        if (renameTask && payload && !payload.conflictPath) {
          payload.conflictPath = destination;
          payload.conflictMetadata = metadata;
          this.database.updateTaskPayload(renameTask.id, payload);
          await this.checkpoint();
        }
        await this.preflightConflictTree(actualPath, destination, kind);
        this.throwIfCancelled();
        if (await this.vault.adapter.exists(destination, false)) {
          throw new Error(`冲突副本目标已被占用，已保留原内容：${destination}`);
        }
        this.database.suppress(actualPath, "rename", undefined, Date.now() + 30_000);
        this.database.suppress(destination, "rename", undefined, Date.now() + 30_000);
        this.suppressLocalRenameTree(actualPath, destination);
        if (file) await this.vault.rename(file, destination);
        else await this.vault.adapter.rename(actualPath, destination);
        this.localPathAliases.clear();
        finish(destination);
        return;
      }
      if (payload?.conflictPath) throw new Error(`冲突副本目标已被占用，已保留原内容：${destination}`);
    }
    throw new Error(`无法为冲突副本分配名称，已保留原内容：${actualPath}`);
  }

  private async atomicWrite(path: string, bytes: Uint8Array, mtime?: number, check?: () => Promise<void>): Promise<void> {
    await this.ensureFolder(path);
    const temporary = temporarySiblingPath(path, "part");
    try {
      await this.vault.adapter.writeBinary(temporary, bytesBuffer(bytes), { mtime: mtimeMilliseconds(mtime) });
      await this.commitTemporary(path, temporary, check);
    } finally {
      if (await this.vault.adapter.exists(temporary, false)) await this.vault.adapter.remove(temporary);
    }
  }

  /** Swap unlike types only after the new file or folder has been staged.
   * Recheck the old folder after moving it out of the editor's namespace. */
  private async commitReplacement(path: string, temporary: string, kind: "file" | "folder", check: () => Promise<void>): Promise<void> {
    const adapter = this.vault.adapter;
    const backup = temporary + ".backup";
    const checkTree = async (candidate: string) => {
      if (kind === "file" && (!this.replacingLocalTrees.has(path) ||
        !await this.matchesDeletionTree(candidate, this.replacingLocalTrees, path))) {
        this.deferMutation(path, "待替换的本地目录内容已变化");
        throw new TaskSkippedError("本地目录已变化");
      }
    };
    await check();
    await checkTree(path);
    this.throwIfCancelled();
    this.database.suppress(path, "write", undefined, Date.now() + 30_000);
    await adapter.rename(path, backup);
    try {
      await checkTree(backup);
      this.throwIfCancelled();
      if (await adapter.exists(path, false)) throw new StaleTaskError("替换期间本地路径被占用");
      await adapter.rename(temporary, path);
      if ((await adapter.stat(path))?.type !== kind) throw new Error("替换后的文件类型不符，已保留原件");
    } catch (error) {
      if (!await adapter.exists(path, false)) await adapter.rename(backup, path);
      else throw new Error(`替换中断，原件保留在 ${backup}`);
      throw error;
    }
    try { await adapter.trashLocal(backup); }
    catch { this.warnings.push(`原件已保留在 ${backup}，请检查本地回收站`); }
  }

  private async commitTemporary(path: string, temporary: string, check?: () => Promise<void>): Promise<void> {
    const existing = await this.vault.adapter.exists(path, false);
    await check?.();
    this.database.suppress(path, "write", undefined, Date.now() + 30_000);
    const backup = `${temporary}.backup`;
    try {
      if (existing) await this.vault.adapter.rename(path, backup);
      await this.vault.adapter.rename(temporary, path);
      if (existing && await this.vault.adapter.exists(backup, false)) await this.vault.adapter.remove(backup);
    } catch (error) {
      if (await this.vault.adapter.exists(temporary, false)) await this.vault.adapter.remove(temporary);
      if (await this.vault.adapter.exists(backup, false) && !await this.vault.adapter.exists(path, false)) await this.vault.adapter.rename(backup, path);
      throw error;
    }
  }
}
