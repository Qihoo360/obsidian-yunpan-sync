import type { ConflictStrategy, SyncStrategy } from "../settings.js";

export interface SyncPolicyRule {
  situation: string;
  handling: string;
}

export interface SyncPolicyDescription {
  title: string;
  rules: readonly SyncPolicyRule[];
  warning?: string;
  suitability: string;
}

export const SYNC_STRATEGY_LABELS: Record<SyncStrategy, string> = {
  "two-way": "双向同步",
  "send-only": "仅发送",
  "send-only-overwrite-remote": "仅发送：覆盖云端变更",
  "receive-only": "仅接收",
  "receive-only-restore-local": "仅接收：还原本地变更",
};

export const CONFLICT_STRATEGY_LABELS: Record<ConflictStrategy, string> = {
  "clean-merge": "无冲突合并",
  "merge-with-markers": "自动合并（保留冲突标记）",
  "local-wins": "本地优先（覆盖服务器）",
  "remote-wins": "服务器优先（覆盖本地）",
};

export const SYNC_POLICY_DESCRIPTIONS: Record<SyncStrategy, SyncPolicyDescription> = {
  "two-way": {
    title: "双向同步",
    rules: [
      { situation: "仅本地变更", handling: "更新云端" },
      { situation: "仅云端变更", handling: "更新本地" },
      { situation: "本地和云端都变更", handling: "按已配置的冲突策略处理" },
      { situation: "一侧删除、另一侧未变更", handling: "将删除同步到另一侧" },
      { situation: "一侧删除、另一侧已变更", handling: "保留已变更内容，并恢复被删除的一侧" },
    ],
    suitability: "适合：需要让笔记库和云端保持双向一致。",
  },
  "send-only": {
    title: "仅发送",
    rules: [
      { situation: "本地新增或修改，且云端未独立删除", handling: "上传到云端" },
      { situation: "云端独立新增或修改", handling: "保留云端，不下载" },
      { situation: "本地和云端都修改", handling: "跳过并保留云端" },
      { situation: "本地删除、云端未变更", handling: "删除云端" },
      { situation: "本地删除、云端也变更", handling: "跳过并保留云端" },
      { situation: "已有同步记录的文件已在云端删除", handling: "保留云端删除，不自动恢复；需要“仅发送：覆盖云端变更”才恢复" },
    ],
    suitability: "适合：以本地为主，同时保护云端独立变更。",
  },
  "send-only-overwrite-remote": {
    title: "仅发送：覆盖云端变更",
    rules: [
      { situation: "本地存在的文件", handling: "创建或覆盖云端文件" },
      { situation: "云端存在、本地不存在", handling: "删除云端" },
      { situation: "同一路径两边不一致", handling: "以本地为准" },
    ],
    warning: "⚠️ 可能删除云端多余文件。",
    suitability: "适合：需要让云端与本地完全一致时使用。",
  },
  "receive-only": {
    title: "仅接收",
    rules: [
      { situation: "云端新增或修改，且本地没有需要保护的删除", handling: "下载到本地" },
      { situation: "本地独立新增或修改", handling: "保留本地，不上传" },
      { situation: "本地和云端都修改", handling: "跳过并保留本地" },
      { situation: "云端删除、本地未变更", handling: "删除本地" },
      { situation: "云端删除、本地也变更", handling: "跳过并保留本地" },
      { situation: "已有同步记录的文件已在本地删除", handling: "保留本地删除，不自动恢复；需要“仅接收：还原本地”才恢复" },
    ],
    suitability: "适合：以云端为主，同时保护本地独立变更。",
  },
  "receive-only-restore-local": {
    title: "仅接收：还原本地变更",
    rules: [
      { situation: "云端存在的文件", handling: "创建或覆盖本地文件" },
      { situation: "本地存在、云端不存在", handling: "删除本地" },
      { situation: "同一路径两边不一致", handling: "以云端为准" },
    ],
    warning: "⚠️ 可能删除本地多余文件。",
    suitability: "适合：需要让本地与云端完全一致时使用。",
  },
};

export const SYNC_POLICY_BASIS = "判断依据：分别与上次同步记录比较。无记录时，宽松模式视同路径、同类型且大小相同的文件为一致；严格模式会逐一比对。";
export const SYNC_POLICY_RISK = "⚠️ 同步可能修改或删除本地文件，建议先手动备份重要文件。冲突可能需手动处理；首次同步需处理所有文件，耗时可能较长。";

export function conflictStrategyDescription(strategy: ConflictStrategy): string {
  switch (strategy) {
    case "clean-merge":
      return "无冲突合并：仅合并双方不重叠的文本修改；重叠修改、二进制文件或缺少共同基线时保留冲突副本。";
    case "merge-with-markers":
      return "自动合并（保留冲突标记）：文本可以合并时直接合并，重叠修改会写入 LOCAL/REMOTE 冲突标记；二进制文件仍使用冲突副本流程。";
    case "local-wins":
      return "本地优先（覆盖服务器）：冲突时使用笔记库内容，并覆盖云端对应内容。";
    case "remote-wins":
      return "服务器优先（覆盖本地）：冲突时使用云端内容，并覆盖笔记库对应内容。";
  }
}

export function confirmButtonLabel(strategy: SyncStrategy, context: "settings" | "manual" | "initial"): string {
  if (context === "settings") return "确认";
  switch (strategy) {
    case "send-only": return "仅发送";
    case "send-only-overwrite-remote": return "覆盖云端并发送";
    case "receive-only": return "仅接收";
    case "receive-only-restore-local": return "还原本地并接收";
    default: return "确认同步";
  }
}
