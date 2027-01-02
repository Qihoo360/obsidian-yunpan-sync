import { SyncDatabase, type SyncTask, type TaskKind } from "../storage/database.js";
import { saveFailure, storageFailure, type StorageError } from "../storage/errors.js";
import { CloudIdentityUnavailableError, OpenApiError } from "../net/openapi-client.js";
import { syncRestrictionError } from "./quota.js";
import { TaskSkippedError } from "./file-policy.js";
import { DownloadCacheError } from "../transfer/download-cache.js";
import { StaleTaskError } from "../transfer/local-change.js";
export { StaleTaskError } from "../transfer/local-change.js";

export type TaskExecutor = (task: SyncTask, checkpoint: () => Promise<void>) => Promise<void>;

/** Only network/server throttling is safe to replay automatically. A rejected
 * name, permission, quota, or local mutation will not become valid by waiting. */
export function isRetryableTaskError(error: unknown): boolean {
  // Cache recovery already retried once; avoid another eight repair cycles.
  if (error instanceof DownloadCacheError || storageFailure(error)) return false;
  if (error instanceof OpenApiError) {
    if (error.status !== undefined) return error.status === 429 || error.status >= 500;
    if (error.errno !== undefined && error.errno >= 400 && error.errno < 500) return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/WindowsPathError|文件名|文件不合规|名称不合规|invalid\s+(?:file\s*)?name|name\s+(?:is\s+)?(?:not\s+allowed|invalid)|permission|forbidden|无权限|权限不足|quota|容量不足|套餐|会员|local file (?:changed|appeared|disappeared)|本地文件.*(?:变化|不存在)/i.test(message)) return false;
  return /request\s+frequent|too many requests|请求频繁|HTTP\s*429|HTTP\s*5\d\d|network|timeout|timed out|offline|econn|dns|网络|连接/i.test(message) ||
    !(error instanceof OpenApiError);
}

export interface TaskRunnerOptions {
  now?: () => number;
  retryDelay?: (attempt: number) => number;
  maxAttempts?: number;
  kinds?: TaskKind[];
  propagateErrors?: boolean;
  checkpoint?: () => Promise<void>;
  /** Only ordinary file downloads can share a bounded checkpoint wait. */
  batchDownload?: (task: SyncTask) => boolean;
  shouldCancel?: () => boolean;
  signal?: AbortSignal;
  concurrency?: number;
  waitForRetries?: boolean;
  dependencies?: boolean;
  onRetryWait?: (until: number) => void;
  taskIds?: readonly string[];
  onTaskSettled?: (task: SyncTask, outcome: "completed" | "skipped") => void;
  onStale?: (task: SyncTask, error: StaleTaskError) => "skip" | "replan";
  onCloudUnavailable?: (task: SyncTask, error: CloudIdentityUnavailableError) => void;
}

export class TaskRunner {
  private readonly now: () => number;
  private readonly retryDelay: (attempt: number) => number;
  private readonly maxAttempts: number;
  private readonly kinds?: TaskKind[];
  private readonly propagateErrors: boolean;
  private readonly checkpoint: () => Promise<void>;
  private readonly shouldCancel: () => boolean;
  private readonly concurrency: number;
  private stopped = false;
  private storageError?: StorageError;
  private downloadBatch?: { count: number; flush: () => void; saved: Promise<void> };
  private skipped = 0;
  private readonly options: TaskRunnerOptions;

  constructor(
    private readonly database: SyncDatabase,
    private readonly executors: Partial<Record<TaskKind, TaskExecutor>>,
    options: TaskRunnerOptions = {},
  ) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.retryDelay = options.retryDelay ?? ((attempt) => Math.min(60_000, 1000 * 2 ** attempt));
    this.maxAttempts = options.maxAttempts ?? 8;
    this.kinds = options.kinds;
    this.propagateErrors = options.propagateErrors ?? false;
    this.checkpoint = async () => {
      if (this.storageError) throw this.storageError;
      try { await options.checkpoint?.(); }
      catch (error) {
        this.stopped = true;
        this.storageError ??= saveFailure(error);
        throw this.storageError;
      }
    };
    this.shouldCancel = () => Boolean(options.signal?.aborted || options.shouldCancel?.());
    this.concurrency = Math.max(1, Math.min(32, Math.floor(options.concurrency ?? 1)));
  }

  private downloadCheckpoint(): Promise<void> {
    // Detach the group before saving so later mutations need their own
    // snapshot even if a prior disk write is still in flight.
    if (!this.downloadBatch) {
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      const flush = () => {
        window.clearTimeout(timer);
        this.options.signal?.removeEventListener("abort", flush);
        this.downloadBatch = undefined;
        release();
      };
      const timer = window.setTimeout(flush, 100);
      // A mobile WebView can suspend timers as it enters the background.
      this.options.signal?.addEventListener("abort", flush, { once: true });
      this.downloadBatch = { count: 0, flush, saved: ready.then(this.checkpoint) };
    }
    const batch = this.downloadBatch;
    if (++batch.count >= this.concurrency || this.stopped || this.shouldCancel()) batch.flush();
    return batch.saved;
  }

  runOne(): Promise<boolean> { return this.runNext(); }

  private async runNext(worker?: { pendingDownload: boolean }): Promise<boolean> {
    if (this.storageError) throw this.storageError;
    if (this.stopped || this.shouldCancel()) return false;
    let task: SyncTask | undefined;
    try {
      task = this.database.claimNextRunnableTask(this.now(), this.kinds, this.options.dependencies, this.options.taskIds);
    } catch (error) {
      // The claim runs before the first await. Stop siblings before they can
      // claim or dispatch a second task against the same broken table.
      this.storageError = storageFailure(error);
      if (this.storageError) this.stopped = true;
      throw this.storageError ?? error;
    }
    if (!task) return false;
    const execute = this.executors[task.kind];
    if (!execute) {
      const message = `No executor registered for ${task.kind}`;
      this.database.failTask(task.id, message);
      
      await this.checkpoint();
      return true;
    }
    try {
      const batch = worker && task.kind === "download" && this.options.batchDownload?.(task);
      const checkpoint = batch ? () => this.downloadCheckpoint() : this.checkpoint;
      await checkpoint();
      if (worker) worker.pendingDownload = false;
      if (this.storageError) throw this.storageError;
      if (this.shouldCancel() || this.stopped) {
        this.database.deferTask(task.id);
        await this.checkpoint();
        return false;
      }
      await execute(task, checkpoint);
      this.database.completeTask(task.id);
      this.options.onTaskSettled?.(task, "completed");
      // A successful ordinary download and this worker's next claim can be
      // persisted together. No new work starts until that write succeeds.
      if (batch) worker.pendingDownload = true;
      else await this.checkpoint();
    } catch (error) {
      // A failed checkpoint says nothing about the outcome of a remote write.
      // Keep completed tasks done and reconcile interrupted tasks on resume.
      const failure = this.storageError ?? storageFailure(error);
      if (failure) {
        this.stopped = true;
        this.storageError = failure;
        throw failure;
      }
      if (error instanceof StaleTaskError && this.options.onStale?.(task, error) === "skip") {
        error = new TaskSkippedError(error.message);
      }
      if (error instanceof StaleTaskError) {
        // A stale snapshot is recoverable. Leave the task queued for the next
        // scan, stop this batch, and never turn it into a permanent failure.
        this.database.deferTask(task.id, error.message);
        this.stopped = true;
        await this.checkpoint();
        return true;
      }
      if (error instanceof CloudIdentityUnavailableError) {
        // A 314 can be returned after a write has been dispatched. Defer the
        // task and let the engine re-scan/reconcile it instead of blindly
        // replaying a potentially successful mutation.
        this.database.deferTask(task.id, "云端暂时不可用，等待重试");
        this.stopped = true;
        this.options.onCloudUnavailable?.(task, error);
        await this.checkpoint();
        return true;
      }
      if (error instanceof TaskSkippedError) {
        this.database.skipRunningTask(task.id);
        this.skipped++;
        this.options.onTaskSettled?.(task, "skipped");
        await this.checkpoint();
        return true;
      }
      if (this.shouldCancel()) {
        this.stopped = true;
        this.database.deferTask(task.id);
        await this.checkpoint();
        return true;
      }
      const restriction = syncRestrictionError(error);
      if (restriction) {
        this.stopped = true;
        this.database.deferTask(task.id, restriction.message);
        await this.checkpoint();
        throw restriction;
      }
      const message = (error instanceof Error ? error.message : String(error)) +
        (error instanceof OpenApiError ? `${error.errno === undefined ? "" : ` (errno: ${error.errno})`}${error.traceId ? ` (trace_id: ${error.traceId})` : ""}` : "");
      const nextAttempt = task.attempt + 1;
      const retryAt = isRetryableTaskError(error) && nextAttempt < this.maxAttempts
        ? this.now() + this.retryDelay(nextAttempt) : undefined;
      this.database.failTask(task.id, message, retryAt);
      await this.checkpoint();
      if (this.propagateErrors) throw error;
    }
    return true;
  }

  async drain(limit = Number.POSITIVE_INFINITY): Promise<number> {
    this.stopped = false;
    const skippedBefore = this.skipped;
    let reserved = 0;
    let processed = 0;
    const worker = async (): Promise<void> => {
      const state = { pendingDownload: false };
      try {
        while (reserved < limit) {
          reserved++;
          if (!await this.runNext(state)) {
            reserved--;
            return;
          }
          processed++;
        }
      } finally {
        // Covers an empty queue, a drain limit, cancellation and retry waits.
        if (state.pendingDownload && !this.storageError) await this.downloadCheckpoint();
      }
    };
    while (true) {
      const workers = Array.from({ length: this.concurrency }, () => worker());
      // The initial claims are synchronous. Release a partial group immediately
      // when some of the slots are uploads or the queue is nearly empty.
      this.downloadBatch?.flush();
      const outcomes = await Promise.allSettled(workers);
      if (this.storageError) throw this.storageError;
      const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      if (failure) throw failure.reason;
      if (!this.options.waitForRetries || this.stopped || this.shouldCancel() || reserved >= limit) break;
      const next = this.database.nextTaskTime(this.kinds, this.options.dependencies, this.options.taskIds);
      if (next === undefined) break;
      this.options.onRetryWait?.(next);
      while (this.now() < next && !this.shouldCancel() && !this.stopped) {
        await new Promise(resolve => window.setTimeout(resolve, Math.min(100, Math.max(1, next - this.now()))));
      }
    }
    return processed - (this.skipped - skippedBefore);
  }

  assertSettled(selected?: ReadonlySet<string>): void {
    const remaining = selected && this.database.listPendingTasks().filter(task => selected.has(task.id));
    const { queued, failed } = remaining ? {
      queued: remaining.filter(task => task.state !== "failed").length,
      failed: remaining.filter(task => task.state === "failed").length,
    } : this.database.taskCounts();
    if (failed > 0) throw new Error(`${failed} sync task${failed === 1 ? "" : "s"} failed`);
    if (queued > 0) throw new Error(`${queued} sync task${queued === 1 ? " is" : "s are"} still queued`);
  }
}
