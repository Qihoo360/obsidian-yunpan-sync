import type { SkippedFile, SkippedFileSource } from "../sync/file-policy.js";
import { formatBytes } from "../account/profile.js";
import { pageItems, renderPager } from "./list-page.js";
import { formatDisplayPath, pathDisplayAttributes } from "./path-display.js";

export interface SkippedFilesActions {
  skip?: (path: string) => void;
  cancel?: () => void;
  retry?: (path: string) => void;
  ignore?: (path: string) => void;
}

export class SkippedFilesList {
  private page = 0;
  private query = "";
  private open = false;
  private sourceLabel(source: SkippedFileSource): string {
    return source === "local" ? "本地" : source === "remote" ? "云端" : "本地和云端";
  }
  render(container: HTMLElement, files: readonly SkippedFile[] = [], query = "", refresh: () => void,
    actions: SkippedFilesActions = {}, pending = false): void {
    if (query !== this.query) { this.query = query; this.page = 0; }
    const matches = query ? files.filter(file => [file.path, file.reason, this.sourceLabel(file.source)].some(value => value.toLowerCase().includes(query.toLowerCase()))) : files;
    if (!matches.length) return;
    const section = container.createEl("details", { cls: "yunpan-sync-skipped-files" });
    section.open = pending || this.open;
    section.addEventListener("toggle", () => { this.open = section.open; });
    const excluded = matches.filter(file => file.excludedByRule).length;
    const skipped = matches.length - excluded;
    const summary = [excluded ? `按规则排除 ${excluded} 项` : "", skipped ? `已跳过 ${skipped} 项` : ""].filter(Boolean).join("，");
    section.createEl("summary", { text: pending ? `待处理 ${matches.length} 项（请选择处理方式）` : summary + "（保留原文件）", cls: "yunpan-sync-collapsible-title" });
    if (pending) section.createEl("p", { text: "以下云端文件无法下载到当前设备。请选择本次跳过或永久忽略后继续，也可以取消同步并修改云端名称后重试。选择前不会执行同步任务。", cls: "setting-item-description" });
    const page = pageItems(matches, this.page);
    this.page = page.page;
    renderPager(section, page.page, page.pages, value => { this.page = value; refresh(); });
    for (const file of page.items) {
      const row = section.createDiv({ cls: "yunpan-sync-skipped-file" });
      row.createDiv({ text: `来源：${this.sourceLabel(file.source)}`, cls: "setting-item-description" });
      const path = row.createDiv({ cls: "yunpan-sync-skipped-file-path" });
      path.createSpan({ text: pending ? file.path : formatDisplayPath(file.path), attr: pathDisplayAttributes(file.path) });
      if (file.size !== undefined && Number.isSafeInteger(file.size) && file.size >= 0) {
        path.createSpan({ text: ` (${formatBytes(file.size)})`, cls: "yunpan-sync-skipped-file-size" });
      }
      row.createDiv({ text: `原因：${file.reason}`, cls: "setting-item-description" });
      if (file.canIgnore && (actions.skip || actions.retry || actions.ignore)) {
        const controls = row.createDiv({ cls: "yunpan-sync-skipped-file-actions" });
        if (pending && actions.skip) controls.createEl("button", { text: "本次跳过", attr: { title: "仅跳过本轮，下次同步会再次提示" } }).addEventListener("click", () => actions.skip?.(file.path));
        if (!pending && actions.retry) controls.createEl("button", { text: "重新检测" }).addEventListener("click", () => actions.retry?.(file.path));
        if (actions.ignore) controls.createEl("button", { text: "永久忽略此文件", attr: { title: "后续同步不再下载此路径，可在过滤规则中恢复" } })
          .addEventListener("click", () => actions.ignore?.(file.path));
      }
    }
    if (pending && actions.cancel) section.createEl("button", { text: "取消同步" }).addEventListener("click", () => actions.cancel?.());
  }
}
