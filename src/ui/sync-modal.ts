import { App, Modal, setIcon } from "obsidian";
import type { EngineStatus } from "../sync/engine.js";
import { groupTransfers, overallTransferProgress, type FileTransferProgress } from "../sync/progress.js";
import { formatBytes } from "../account/profile.js";
import type { SyncTask } from "../storage/database.js";
import { isSuccessfulSyncMessage, SYNC_UNCHANGED_MESSAGE } from "../sync/outcome.js";
import { classifySyncError } from "../sync/error-guidance.js";
import { WindowsPathError } from "../domain/paths.js";
import { authorizedSelection, requiresExplicitReview, type PlannedChange } from "../sync/task-policy.js";
import { failedTaskPresentation, taskActionLabel } from "./task-presentation.js";
import { pageItems, renderPager } from "./list-page.js";
import { TransferList } from "./transfer-list.js";
import { SkippedFilesList } from "./skipped-files.js";
import { renderIgnoreFileAction } from "./failed-record-action.js";
import { formatDisplayPath, pathDisplayAttributes } from "./path-display.js";
import { trackModalViewport } from "./modal-viewport.js";
import type { ConflictStrategy, SyncStrategy } from "../settings.js";
import {
  CONFLICT_STRATEGY_LABELS,
  SYNC_POLICY_BASIS,
  SYNC_POLICY_DESCRIPTIONS,
  SYNC_POLICY_RISK,
  SYNC_STRATEGY_LABELS,
  confirmButtonLabel,
  conflictStrategyDescription,
} from "../domain/sync-policy-copy.js";

export interface SyncModalOwner {
  app: App;
  currentStatus: EngineStatus;
  transferProgress: readonly FileTransferProgress[];
  failedTasks: readonly SyncTask[];
  isSyncing: boolean;
  cancelSync(): void;
  resumeSync(): void;
  hideSyncProgress(modal: SyncProgressModal): void;
  retryTask(id: string): Promise<void>;
  openVaultPath(path: string): Promise<void>;
  removeFailedTask(id: string): Promise<void>;
  ignoreTask(id: string): Promise<void>;
  skipIncompatiblePath(path: string): void;
  cancelIncompatibleFiles(): void;
  retrySkippedPath(path: string): Promise<void>;
  ignoreSkippedPath(path: string): Promise<void>;
  resolveSyncRestriction?(): Promise<void>;
}


export type SyncSelectionScope = "once" | "settings";

export interface SyncSelection {
  syncStrategy: SyncStrategy;
  conflictStrategy: ConflictStrategy;
  /** Manual selections can be limited to the current run. Older callers default to settings. */
  scope?: SyncSelectionScope;
}

export type SyncSelectionContext = "manual" | "initial";

export interface SyncPolicyModalOwner {
  app: App;
}

export class SyncPolicyModal extends Modal {
  private resolve?: (selection: SyncSelection | undefined) => void;
  private stopViewport?: () => void;
  private syncStrategy: SyncStrategy;
  private conflictStrategy: ConflictStrategy;
  private selectionScope: SyncSelectionScope = "settings";

  constructor(
    owner: SyncPolicyModalOwner,
    initial: SyncSelection,
    private readonly remoteRoot: string,
    private readonly context: SyncSelectionContext,
  ) {
    super(owner.app);
    this.syncStrategy = initial.syncStrategy;
    this.conflictStrategy = initial.conflictStrategy;
    this.selectionScope = initial.scope ?? "settings";
  }

  choose(): Promise<SyncSelection | undefined> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  private finish(selection: SyncSelection | undefined): void {
    const resolve = this.resolve;
    this.resolve = undefined;
    this.close();
    resolve?.(selection);
  }

  onClose(): void {
    this.stopViewport?.();
    this.stopViewport = undefined;
    this.resolve?.(undefined);
    this.resolve = undefined;
  }

  onOpen(): void {
    this.modalEl.addClass("yunpan-sync-modal", "yunpan-sync-policy-modal");
    this.stopViewport = trackModalViewport(this.modalEl);
    this.render();
  }

  private render(): void {
    this.contentEl.empty();
    const scroll = this.contentEl.createDiv({ cls: "yunpan-sync-policy-scroll" });
    scroll.createEl("h2", { text: "同步确认" });
    scroll.createDiv({
      text: `远程目录：${this.remoteRoot || "/"}`,
      cls: "yunpan-sync-policy-remote-root",
    });

    const body = scroll.createDiv({ cls: "yunpan-sync-policy-columns" });
    const choices = body.createDiv({ cls: "yunpan-sync-policy-choices" });
    this.renderChoiceGroup(choices, "同步方式", Object.entries(SYNC_STRATEGY_LABELS) as [SyncStrategy, string][], this.syncStrategy,
      value => { this.syncStrategy = value; this.render(); });
    if (this.syncStrategy === "two-way") {
      this.renderChoiceGroup(choices, "冲突处理", Object.entries(CONFLICT_STRATEGY_LABELS) as [ConflictStrategy, string][], this.conflictStrategy,
        value => { this.conflictStrategy = value; this.render(); });
      choices.createDiv({
        text: "合并策略仅适用于支持合并的文件。",
        cls: "setting-item-description yunpan-sync-policy-conflict",
      });
      if (this.conflictStrategy === "merge-with-markers") choices.createDiv({
        text: "自动合并只处理可安全识别的 UTF-8 文本；二进制文件仍使用冲突副本流程。",
        cls: "setting-item-description yunpan-sync-policy-conflict",
      });
    }

    const details = body.createDiv({ cls: "yunpan-sync-policy-details" });
    const policy = SYNC_POLICY_DESCRIPTIONS[this.syncStrategy];
    details.createEl("h3", { text: "同步规则" });
    const rules = this.syncStrategy === "two-way"
      ? policy.rules.map((rule, index) => index === 2
        ? { ...rule, handling: CONFLICT_STRATEGY_LABELS[this.conflictStrategy] }
        : rule)
      : policy.rules;
    this.renderPolicyTable(details, policy, rules);

    const explanation = scroll.createDiv({ cls: "yunpan-sync-policy-explanation" });
    if (policy.warning) explanation.createDiv({ text: policy.warning, cls: "yunpan-sync-policy-warning" });
    explanation.createDiv({ text: SYNC_POLICY_BASIS, cls: "setting-item-description yunpan-sync-policy-basis" });
    explanation.createDiv({
      text: "“保留”或“跳过”不会标记为已同步，下次仍会按照同步记录重新判断。",
      cls: "setting-item-description yunpan-sync-policy-retain-note",
    });
    explanation.createDiv({ text: SYNC_POLICY_RISK, cls: "yunpan-sync-policy-risk" });

    const footer = this.contentEl.createDiv({ cls: "yunpan-sync-modal-footer yunpan-sync-policy-footer" });
    if (this.context === "manual") {
      const scope = footer.createDiv({ cls: "yunpan-sync-policy-scope" });
      this.renderScopeChoice(scope, "本次生效", "once");
      this.renderScopeChoice(scope, "同步设置", "settings");
    }
    const buttons = footer.createDiv({ cls: "yunpan-sync-policy-actions" });
    buttons.createEl("button", { text: "取消" }).addEventListener("click", () => this.finish(undefined));
    const confirm = buttons.createEl("button", { text: confirmButtonLabel(this.syncStrategy, this.context), cls: "mod-cta" });
    confirm.addEventListener("click", () => this.finish({
      syncStrategy: this.syncStrategy, conflictStrategy: this.conflictStrategy,
      scope: this.context === "manual" ? this.selectionScope : "settings",
    }));
  }

  private renderPolicyTable(
    parent: HTMLElement,
    policy: typeof SYNC_POLICY_DESCRIPTIONS[SyncStrategy],
    rules = policy.rules,
  ): void {
    const table = parent.createEl("table", { cls: "yunpan-sync-policy-table" });
    const head = table.createEl("thead").createEl("tr");
    head.createEl("th", { text: "情况" });
    head.createEl("th", { text: "本次处理" });
    const rows = table.createEl("tbody");
    for (const rule of rules) {
      const row = rows.createEl("tr");
      row.createEl("td", { text: rule.situation });
      row.createEl("td", { text: rule.handling });
    }
  }

  private renderScopeChoice(parent: HTMLElement, label: string, scope: SyncSelectionScope): void {
    const row = parent.createEl("label", { cls: "yunpan-sync-policy-scope-option" });
    const input = row.createEl("input", { type: "radio" });
    input.name = "同步范围";
    input.value = scope;
    input.checked = this.selectionScope === scope;
    input.addEventListener("change", () => { if (input.checked) { this.selectionScope = scope; this.render(); } });
    row.createSpan({ text: label });
  }

  private renderChoiceGroup<T extends SyncStrategy | ConflictStrategy>(
    parent: HTMLElement,
    title: string,
    options: readonly [T, string][],
    selected: T,
    onChange: (value: T) => void,
  ): void {
    const group = parent.createDiv({ cls: "yunpan-sync-policy-choice-group" });
    group.createEl("h3", { text: title });
    for (const [value, label] of options) {
      const row = group.createEl("label", { cls: "yunpan-sync-policy-choice" });
      row.toggleClass("is-selected", value === selected);
      const input = row.createEl("input", { type: "radio" });
      input.name = title;
      input.value = value;
      input.checked = value === selected;
      input.addEventListener("change", () => { if (input.checked) onChange(value); });
      row.createSpan({ text: label });
    }
  }
}

/** The settings page confirmation is intentionally separate from manual sync selection. */
export class SyncPolicyConfirmModal extends Modal {
  private resolve?: (confirmed: boolean | undefined) => void;

  constructor(owner: SyncPolicyModalOwner, private readonly strategy: SyncStrategy) {
    super(owner.app);
  }

  confirm(): Promise<boolean | undefined> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  private finish(confirmed: boolean | undefined): void {
    const resolve = this.resolve;
    this.resolve = undefined;
    this.close();
    resolve?.(confirmed);
  }

  onClose(): void {
    this.resolve?.(undefined);
    this.resolve = undefined;
  }

  onOpen(): void {
    this.modalEl.addClass("yunpan-sync-modal", "yunpan-sync-policy-confirm-modal");
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: "确认同步策略" });
    const policy = SYNC_POLICY_DESCRIPTIONS[this.strategy];
    this.contentEl.createEl("h3", { text: policy.title, cls: "yunpan-sync-policy-confirm-title" });
    const table = this.contentEl.createEl("table", { cls: "yunpan-sync-policy-table" });
    const head = table.createEl("thead").createEl("tr");
    head.createEl("th", { text: "情况" });
    head.createEl("th", { text: "本次处理" });
    const rows = table.createEl("tbody");
    for (const rule of policy.rules) {
      const row = rows.createEl("tr");
      row.createEl("td", { text: rule.situation });
      row.createEl("td", { text: rule.handling });
    }
    if (policy.warning) this.contentEl.createDiv({ text: policy.warning, cls: "yunpan-sync-policy-warning" });
    this.contentEl.createDiv({ text: policy.suitability, cls: "setting-item-description yunpan-sync-policy-confirm-suitability" });
    const footer = this.contentEl.createDiv({ cls: "yunpan-sync-modal-footer yunpan-sync-policy-confirm-footer" });
    footer.createEl("button", { text: "取消" }).addEventListener("click", () => this.finish(undefined));
    footer.createEl("button", { text: "确认", cls: "mod-cta" }).addEventListener("click", () => this.finish(true));
  }
}

/** Conflict strategy changes use their own small settings confirmation. */
export class ConflictPolicyConfirmModal extends Modal {
  private resolve?: (confirmed: boolean | undefined) => void;

  constructor(owner: SyncPolicyModalOwner, private readonly strategy: ConflictStrategy) {
    super(owner.app);
  }

  confirm(): Promise<boolean | undefined> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  private finish(confirmed: boolean | undefined): void {
    const resolve = this.resolve;
    this.resolve = undefined;
    this.close();
    resolve?.(confirmed);
  }

  onClose(): void {
    this.resolve?.(undefined);
    this.resolve = undefined;
  }

  onOpen(): void {
    this.modalEl.addClass("yunpan-sync-modal", "yunpan-conflict-policy-confirm-modal");
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: "确认冲突策略" });
    this.contentEl.createEl("h3", { text: CONFLICT_STRATEGY_LABELS[this.strategy], cls: "yunpan-conflict-policy-confirm-title" });
    this.contentEl.createDiv({ text: conflictStrategyDescription(this.strategy), cls: "setting-item-description" });
    if (this.strategy === "merge-with-markers") this.contentEl.createDiv({
      text: "自动合并只处理可安全识别的 UTF-8 文本；二进制文件仍使用冲突副本流程。",
      cls: "setting-item-description",
    });
    const footer = this.contentEl.createDiv({ cls: "yunpan-sync-modal-footer" });
    footer.createEl("button", { text: "取消" }).addEventListener("click", () => this.finish(undefined));
    footer.createEl("button", { text: "确认", cls: "mod-cta" }).addEventListener("click", () => this.finish(true));
  }
}

export class SyncProgressModal extends Modal {
  private headingTitleEl?: HTMLElement;
  private iconEl?: HTMLElement;
  private bodyEl?: HTMLElement;
  private summaryEl?: HTMLElement;
  private pendingEl?: HTMLElement;
  private recordsEl?: HTMLElement;
  private historyEl?: HTMLElement;
  private footerEl?: HTMLElement;
  private stopButton?: HTMLButtonElement;
  private resumeButton?: HTMLButtonElement;
  private hideButton?: HTMLButtonElement;
  private restrictionButton?: HTMLButtonElement;
  private transitioning = false;
  private readonly transferList = new TransferList();
  private readonly skippedList = new SkippedFilesList();
  private readonly pendingFilesList = new SkippedFilesList();
  private iconName?: string;
  private failurePage = 0;
  private scanPage = 0;
  private query = "";
  private searchTimer?: number;

  constructor(private readonly owner: SyncModalOwner) { super(owner.app); }

  onOpen(): void {
    this.modalEl.addClass("yunpan-sync-modal");
    this.contentEl.empty();
    const heading = this.contentEl.createDiv({ cls: "yunpan-sync-modal-heading" });
    this.iconEl = heading.createDiv({ cls: "yunpan-sync-modal-icon" });
    this.iconName = undefined;
    this.headingTitleEl = heading.createEl("h2");
    const search = this.contentEl.createEl("input", { type: "search", cls: "yunpan-sync-progress-search", placeholder: "按传输路径搜索...",
      attr: { "aria-label": "搜索传输文件" } });
    search.addEventListener("input", () => {
      if (this.searchTimer) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => { this.query = search.value.trim().toLowerCase(); this.transferList.resetPages(); this.render(); }, 150);
    });
    this.bodyEl = this.contentEl.createDiv({ cls: "yunpan-sync-modal-body" });
    this.summaryEl = this.bodyEl.createDiv();
    this.pendingEl = this.bodyEl.createDiv();
    this.recordsEl = this.bodyEl.createDiv();
    this.historyEl = this.bodyEl.createDiv();
    this.footerEl = this.contentEl.createDiv({ cls: "yunpan-sync-modal-footer" });
    this.restrictionButton = this.footerEl.createEl("button", { cls: "mod-cta yunpan-sync-restriction-action" });
    this.restrictionButton.addEventListener("click", () => void this.owner.resolveSyncRestriction?.());
    this.resumeButton = this.footerEl.createEl("button", { text: "恢复同步", cls: "mod-cta" });
    this.resumeButton.addEventListener("click", () => {
      if (!this.resumeButton!.disabled && !this.resumeButton!.hidden) this.owner.resumeSync();
    });
    this.stopButton = this.footerEl.createEl("button", { text: "停止同步", cls: "mod-warning" });
    this.stopButton.addEventListener("click", () => {
      if (this.stopButton!.disabled || this.stopButton!.hidden) return;
      this.stopButton!.disabled = true;
      this.stopButton!.setText("正在停止…");
      this.owner.cancelSync();
    });
    this.hideButton = this.footerEl.createEl("button", { text: "隐藏" });
    this.hideButton.addEventListener("click", () => this.hide());
    this.render();
  }

  render(): void {
    if (!this.headingTitleEl || !this.iconEl || !this.bodyEl || !this.footerEl) return;
    const status = this.owner.currentStatus;
    const completed = status.phase === "idle" && isSuccessfulSyncMessage(status.message);
    const unchanged = completed && status.message === SYNC_UNCHANGED_MESSAGE;
    const cleared = status.phase === "idle" && status.message === "失败记录已清除，可重新同步";
    const failed = status.phase === "error" || (status.phase === "idle" && !completed && this.owner.failedTasks.length > 0);
    const stopped = status.phase === "paused";
    this.headingTitleEl.setText(completed ? status.message : failed ? "同步失败" : stopped ? "同步已停止" : status.message);
    const iconName = completed ? "circle-check" : failed ? "circle-alert" : stopped ? "circle-stop" : "refresh-cw";
    if (this.iconName !== iconName) { setIcon(this.iconEl, iconName); this.iconName = iconName; }
    this.iconEl.toggleClass("is-spinning", status.phase !== "idle" && status.phase !== "confirmation" && !completed && !failed && !stopped && !cleared);
    this.iconEl.toggleClass("is-success", completed);
    this.iconEl.toggleClass("is-error", failed);
    const scrollTop = this.bodyEl.scrollTop;
    this.renderProgress(unchanged, failed, stopped, cleared);
    this.renderFooter(completed || failed || cleared, stopped);
    this.bodyEl.scrollTop = scrollTop;
  }

  hide(): void { this.close(); }
  closeForTransition(): void { this.transitioning = true; this.close(); }

  onClose(): void {
    if (this.searchTimer) window.clearTimeout(this.searchTimer);
    if (!this.transitioning) this.owner.hideSyncProgress(this);
  }

  private renderProgress(unchanged: boolean, failed: boolean, stopped: boolean, cleared: boolean): void {
    // Keep transfer containers mounted across every progress refresh so native
    // pointer and keyboard clicks retain their original pagination targets.
    const body = this.summaryEl!;
    body.empty();
    this.recordsEl!.empty();
    this.pendingEl!.hidden = unchanged || cleared;
    this.historyEl!.hidden = unchanged || cleared;
    if (cleared) {
      body.createDiv({ text: this.owner.currentStatus.message, cls: "yunpan-sync-modal-message" });
      return;
    }
    this.pendingFilesList.render(body, this.owner.currentStatus.pendingFiles, "", () => this.render(), {
      skip: path => this.owner.skipIncompatiblePath(path),
      ignore: path => void this.owner.ignoreSkippedPath(path),
      cancel: () => this.owner.cancelIncompatibleFiles(),
    }, true);
    this.skippedList.render(body, this.owner.currentStatus.skippedFiles, this.query, () => this.render(), {
      retry: path => void this.owner.retrySkippedPath(path),
      ignore: path => void this.owner.ignoreSkippedPath(path),
    });
    if (unchanged) {
      body.createDiv({ text: "本地与云端内容一致，无需同步", cls: "yunpan-sync-modal-message is-unchanged" });
      return;
    }
    const transfers = this.owner.transferProgress;
    const { summary, percent, operationTotal, operationCompleted } = overallTransferProgress(transfers, this.owner.currentStatus);
    const groups = groupTransfers(transfers, this.query);
    if (summary.activePath) body.createDiv({ text: formatDisplayPath(summary.activePath), cls: "yunpan-sync-modal-current",
      attr: pathDisplayAttributes(summary.activePath) });
    if (operationTotal > 0) {
      const panel = body.createDiv({ cls: "yunpan-sync-modal-progress-panel" });
      const label = panel.createDiv({ cls: "yunpan-sync-total-heading" });
      label.createSpan({ text: "总进度", cls: "yunpan-sync-modal-label" });
      if (percent !== undefined) label.createSpan({ text: `${percent}%`, cls: "yunpan-sync-total-percent" });
      if (percent !== undefined) {
        const bar = panel.createDiv({ cls: "yunpan-sync-modal-progress-track", attr: { role: "progressbar",
          "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(percent), "aria-label": "同步总进度" } });
        bar.createDiv({ cls: "yunpan-sync-modal-progress-fill" }).style.width = `${percent}%`;
      }
      const { phase, message, completed } = this.owner.currentStatus;
      const quantity = phase === "idle" && isSuccessfulSyncMessage(message) && completed !== undefined
        ? `本轮已处理 ${completed} 项` : `已完成 ${operationCompleted} / ${operationTotal} 项`;
      const bytes = summary.totalBytes > 0 ? ` · ${formatBytes(summary.completedBytes)} / ${formatBytes(summary.totalBytes)}` : "";
      panel.createDiv({ text: `${quantity}${bytes}`, cls: "yunpan-sync-total-detail" });
    } else body.createDiv({ text: this.owner.currentStatus.message, cls: "yunpan-sync-total-detail" });
    if (failed || stopped) {
      const guidance = classifySyncError(this.owner.currentStatus.lastError ?? this.owner.currentStatus.message);
      const message = body.createDiv({ cls: "yunpan-sync-modal-message is-error" });
      message.createEl("strong", { text: guidance.title });
      message.createDiv({ text: guidance.detail });
    }
    this.transferList.render(this.pendingEl!, groups.pending, false, this.owner, () => this.render(), "modal");
    const transferIds = new Set(transfers.map(item => item.id));
    const otherFailures = this.owner.failedTasks.filter(task => !transferIds.has(task.id));
    if (otherFailures.length > 0) {
      const list = this.recordsEl!.createDiv({ cls: "yunpan-sync-modal-failure-list" });
      list.createEl("h4", { text: "失败文件" });
      const page = pageItems(otherFailures, this.failurePage);
      this.failurePage = page.page;
      renderPager(list, page.page, page.pages, value => { this.failurePage = value; this.render(); });
      for (const task of page.items) {
        const presentation = failedTaskPresentation(task);
        const row = list.createDiv({ cls: `yunpan-sync-modal-failure is-${task.state}` });
        row.createSpan({ text: presentation.action, cls: "yunpan-sync-modal-transfer-action" });
        const detail = row.createDiv({ cls: "yunpan-sync-modal-transfer-detail" });
        detail.createSpan({ text: formatDisplayPath(presentation.path), cls: "yunpan-sync-modal-transfer-path",
          attr: pathDisplayAttributes(presentation.path) });
        detail.createDiv({ text: presentation.detail,
          cls: "setting-item-description" });
        const actions = row.createDiv({ cls: "yunpan-sync-modal-failure-actions" });
        const retry = actions.createEl("button", { text: "重试此文件", cls: "yunpan-sync-modal-transfer-action-button" });
        retry.disabled = this.owner.isSyncing;
        retry.addEventListener("click", () => void this.owner.retryTask(presentation.retryTaskId));
        const remove = actions.createEl("button", { text: "删除记录", cls: "yunpan-sync-modal-transfer-action-button",
          attr: { title: "仅清除失败记录，下次同步仍会重新检测此文件" } });
        remove.disabled = this.owner.isSyncing;
        remove.addEventListener("click", () => void this.owner.removeFailedTask(presentation.retryTaskId));
        renderIgnoreFileAction(actions, presentation.retryTaskId, this.owner);
      }
    }
    if (this.owner.currentStatus.fileFailures?.length) {
      const list = this.recordsEl!.createDiv({ cls: "yunpan-sync-modal-failure-list" });
      if (otherFailures.length === 0) list.createEl("h4", { text: "失败文件" });
      const page = pageItems(this.owner.currentStatus.fileFailures, this.scanPage);
      this.scanPage = page.page;
      renderPager(list, page.page, page.pages, value => { this.scanPage = value; this.render(); });
      for (const failure of page.items) {
        const row = list.createDiv({ cls: "yunpan-sync-modal-failure is-failed" });
        row.createSpan({ text: "扫描", cls: "yunpan-sync-modal-transfer-action" });
        const detail = row.createDiv({ cls: "yunpan-sync-modal-transfer-detail" });
        detail.createSpan({ text: formatDisplayPath(failure.path), cls: "yunpan-sync-modal-transfer-path",
          attr: pathDisplayAttributes(failure.path) });
        detail.createDiv({ text: classifySyncError(failure.error).detail, cls: "setting-item-description" });
        if (failure.id) {
          const actions = row.createDiv({ cls: "yunpan-sync-modal-failure-actions" });
          const retry = actions.createEl("button", { text: "重新检测" });
          retry.disabled = this.owner.isSyncing;
          retry.addEventListener("click", () => void this.owner.retryTask(failure.id!));
          if (failure.source === "local" && failure.error instanceof WindowsPathError) {
            const open = actions.createEl("button", { text: "打开此文件" });
            open.disabled = this.owner.isSyncing;
            open.addEventListener("click", () => {
              this.hide();
              void this.owner.openVaultPath(failure.path);
            });
          }
        }
      }
    }
    this.transferList.render(this.historyEl!, groups.completed, true, this.owner, () => this.render(), "modal");
  }

  private renderFooter(finished: boolean, stopped: boolean): void {
    // Keep the same native click targets while progress updates. Replacing a
    // button between mouse-down and mouse-up prevents the browser's click event.
    const restriction = this.owner.currentStatus.restriction;
    this.restrictionButton!.hidden = !restriction;
    if (restriction) this.restrictionButton!.setText(
      restriction.kind === "membership" ? "去续费" : restriction.kind === "capacity" ? "去扩容" : "刷新后重试");
    const stopping = this.owner.currentStatus.phase === "stopping";
    this.resumeButton!.hidden = !stopped;
    this.resumeButton!.disabled = !stopped;
    this.stopButton!.hidden = finished || stopped;
    this.stopButton!.disabled = stopping || finished;
    this.stopButton!.setText(stopping ? "正在停止…" : "停止同步");
    this.hideButton!.setText(finished || stopped ? "关闭" : "隐藏");
  }
}

export class SyncTaskPreviewModal extends Modal {
  private selected = new Set<string>();
  private resolve?: (selected: ReadonlySet<string> | undefined) => void;
  private page = 0;
  private searchTimer?: number;

  constructor(owner: SyncModalOwner, private readonly tasks: readonly SyncTask[], private readonly remoteRoot: string,
    private readonly initial = false, private readonly syncStrategy = "two-way") {
    super(owner.app);
    this.selected = new Set(tasks.map((task) => task.id));
  }

  choose(): Promise<ReadonlySet<string> | undefined> {
    return new Promise((resolve) => { this.resolve = resolve; this.open(); });
  }

  private countdownTimer?: number;
  cancel(): void { this.finish(undefined); }

  private strategyDescription(): string {
    if (this.syncStrategy === "send-only") return "仅发送本地变化";
    if (this.syncStrategy === "send-only-overwrite-remote") return "以本地目录为准并覆盖云端";
    if (this.syncStrategy === "receive-only") return "仅接收云端变化";
    if (this.syncStrategy === "receive-only-restore-local") return "以云端目录为准并还原本地";
    return "双向同步";
  }

  onOpen(): void {
    this.modalEl.addClass("yunpan-sync-modal", "yunpan-sync-task-modal");
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: this.initial ? "确认首次同步" : "同步任务列表" });
    const review = this.tasks.some(requiresExplicitReview);
    const autoStart = this.initial && !review;
    const summary = `当前笔记库将与云端 ${this.remoteRoot} ${this.strategyDescription()}。`;
    const description = this.contentEl.createEl("p", {
      text: summary + (review ? "本次涉及删除、覆盖、改名或冲突处理，请核对后点击继续。关联的冲突任务需一起选择，取消子项会取消上级目录的删除。"
        : autoStart ? "10 秒后自动开始。搜索、翻页或调整勾选后，需点击继续。"
        : "请勾选要执行的任务。新建目录时，请先勾选父目录。"),
      cls: "setting-item-description yunpan-sync-task-description",
    });
    const toolbar = this.contentEl.createDiv({ cls: "yunpan-sync-task-toolbar" });
    const count = toolbar.createEl("button", { text: `全部 (${this.tasks.length})`, cls: "is-active" });
    const search = toolbar.createEl("input", { type: "search", placeholder: "按路径搜索..." });
    const table = this.contentEl.createDiv({ cls: "yunpan-sync-task-table" });
    const pagination = this.contentEl.createDiv();
    const footer = this.contentEl.createDiv({ cls: "yunpan-sync-modal-footer" });
    const continueButton = footer.createEl("button", { cls: "mod-cta" });
    footer.createEl("button", { text: "取消" }).addEventListener("click", () => this.finish(undefined));

    let remaining = autoStart ? 10 : undefined;
    const pauseCountdown = () => {
      if (remaining === undefined) return;
      if (this.countdownTimer !== undefined) window.clearInterval(this.countdownTimer);
      this.countdownTimer = undefined;
      description.setText(summary + "已停止倒计时。请核对勾选项后点击继续，或点击取消退出。");
      remaining = undefined;
    };
    const conflicts = new Set(this.tasks.filter(t => (t.payload as PlannedChange).conflict).map(t => t.id));
    const select = (rows: readonly SyncTask[], checked: boolean) => {
      const groups = new Set<string>();
      for (const task of rows) {
        if (!checked) { this.selected.delete(task.id); continue; }
        this.selected.add(task.id);
        const owner = (task.payload as PlannedChange).derivedFrom ?? task.id;
        if (conflicts.has(owner)) groups.add(owner);
      }
      if (groups.size) for (const task of this.tasks) {
        if (groups.has(task.id) || groups.has((task.payload as PlannedChange).derivedFrom ?? "")) this.selected.add(task.id);
      }
      this.selected = authorizedSelection(this.tasks, this.selected);
      pauseCountdown();
      if (checked && rows.some(row => !this.selected.has(row.id))) {
        description.setText(summary + "部分操作缺少关联任务。请先勾选要新建的父目录，或勾选要删除的全部子项。");
      }
    };
    const updateContinueButton = () => {
      continueButton.setText(`继续 (${this.selected.size})${remaining === undefined ? "" : ` · ${remaining}s 后自动确认`}`);
      continueButton.disabled = this.tasks.length > 0 && this.selected.size === 0;
    };

    const render = () => {
      count.setText(`全部 (${this.tasks.length})`);
      updateContinueButton();
      table.empty();
      const query = search.value.trim().toLocaleLowerCase("zh-CN");
      const visible = this.tasks.filter(item => {
        const change = item.payload as PlannedChange;
        return !query || [item.path, change.destination, change.mergeTarget].some(path => path?.toLocaleLowerCase("zh-CN").includes(query));
      });
      const header = table.createDiv({ cls: "yunpan-sync-task-row yunpan-sync-task-header" });
      const selectAll = header.createEl("input", { type: "checkbox", attr: { "aria-label": "选择全部匹配任务" } });
      const selectedVisible = visible.filter((task) => this.selected.has(task.id)).length;
      selectAll.checked = visible.length > 0 && selectedVisible === visible.length;
      selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
      selectAll.addEventListener("change", () => {
        select(visible, selectAll.checked);
        render();
      });
      header.createSpan({ text: "操作" });
      header.createSpan({ text: "本地路径" });
      header.createSpan({ text: "远程路径" });
      const page = pageItems(visible, this.page);
      this.page = page.page;
      pagination.empty();
      renderPager(pagination, page.page, page.pages, value => { pauseCountdown(); this.page = value; render(); });
      for (const task of page.items) {
        const row = table.createDiv({ cls: "yunpan-sync-task-row" });
        const action = taskActionLabel(task);
        const checkbox = row.createEl("input", { type: "checkbox", attr: { "aria-label": `${action} ${task.path}` } });
        checkbox.checked = this.selected.has(task.id);
        checkbox.addEventListener("change", () => { select([task], checkbox.checked); render(); });
        const change = task.payload as PlannedChange;
        const absolute = (path: string) => `${this.remoteRoot.replace(/\/$/, "")}/${path}`;
        const remoteFullPath = change.mergeTarget ? `${absolute(change.mergeTarget)} 或 ${absolute(task.path)}`
          : change.destination && task.kind !== "local-rename" ? `${absolute(task.path)} → ${absolute(change.destination)}`
          : absolute(change.destination ?? task.path);
        const localPath = change.destination && task.kind === "local-rename" ? `${task.path} → ${change.destination}` : task.path;
        row.createSpan({ text: action, cls: "yunpan-sync-task-action" });
        row.createSpan({ text: formatDisplayPath(localPath), cls: "yunpan-sync-task-path", attr: pathDisplayAttributes(localPath) });
        row.createSpan({ text: formatDisplayPath(remoteFullPath), cls: "yunpan-sync-task-remote", attr: pathDisplayAttributes(remoteFullPath) });
      }
    };
    search.addEventListener("input", () => {
      pauseCountdown();
      updateContinueButton();
      if (this.searchTimer) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => { this.page = 0; render(); }, 150);
    });
    continueButton.addEventListener("click", () => this.finish(new Set(this.selected)));
    render();
    if (autoStart) this.countdownTimer = window.setInterval(() => {
      remaining = Math.max(0, remaining! - 1);
      updateContinueButton();
      if (remaining === 0) {
        // Only untouched, non-destructive initial plans can reach this point.
        this.finish(new Set(this.selected));
      }
    }, 1000);
  }

  onClose(): void {
    if (this.searchTimer) window.clearTimeout(this.searchTimer);
    if (this.countdownTimer) { window.clearInterval(this.countdownTimer); this.countdownTimer = undefined; }
    if (this.resolve) this.finish(undefined);
  }

  private finish(selected: ReadonlySet<string> | undefined): void {
    const resolve = this.resolve;
    this.resolve = undefined;
    this.close();
    resolve?.(selected);
  }
}
