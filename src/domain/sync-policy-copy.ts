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
      { situation: "一侧删除、另一侧已变更", handling: "保留修改。云端已删除时，本地修改另存为冲突副本。" },
    ],
    suitability: "适合：需要让笔记库和云端保持双向一致。",
  },
  "send-only": {
    title: "仅发送",
    rules: [
      { situation: "本地新增，或本地修改且云端未变更", handling: "上传到云端" },
      { situation: "云端独立新增或修改", handling: "保留云端，不下载" },
      { situation: "本地和云端都修改", handling: "跳过并保留云端" },
      { situation: "本地删除、云端未变更", handling: "删除云端" },
      { situation: "本地删除、云端也变更", handling: "跳过并保留云端" },
      { situation: "已有同步记录的文件已在云端删除", handling: "保留云端删除。要恢复，请用“仅发送：覆盖云端变更”" },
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
    warning: "⚠️ 会覆盖同名内容，可能删除云端多余文件。用文件替换目录时，目录中的内容将一起移入云端回收站。",
    suitability: "适合：需要让云端与本地完全一致时使用。",
  },
  "receive-only": {
    title: "仅接收",
    rules: [
      { situation: "云端新增，或云端修改且本地未变更", handling: "下载到本地" },
      { situation: "本地独立新增或修改", handling: "保留本地，不上传" },
      { situation: "本地和云端都修改", handling: "跳过并保留本地" },
      { situation: "云端删除、本地未变更", handling: "删除本地" },
      { situation: "云端删除、本地也变更", handling: "跳过并保留本地" },
      { situation: "已有同步记录的文件已在本地删除", handling: "保留本地删除。要恢复，请用“仅接收：还原本地变更”" },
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
    warning: "⚠️ 会覆盖同名内容，可能删除本地多余文件。用文件替换目录时，目录中的内容也会被替换。",
    suitability: "适合：需要让本地与云端完全一致时使用。",
  },
};

export const SYNC_POLICY_BASIS = "以两端上次同步记录为准。比较文件时，双方都有内容哈希就比较哈希，否则同时比较大小和修改时间。首次同步遇到同名不同内容的文件，双向同步按冲突策略处理，普通单向同步保留目标端内容。";
export const SYNC_POLICY_RISK = "同步可能覆盖或删除文件，请先备份。仅发送和仅接收都会同步来源端的删除，并保留目标端独立修改或删除的内容。覆盖、还原模式会以来源端为准。";

export function conflictStrategyDescription(strategy: ConflictStrategy): string {
  switch (strategy) {
    case "clean-merge":
      return "有共同版本时，合并互不重叠的文本修改。修改重叠、缺少共同版本或文件无法合并时，保留本地冲突副本。";
    case "merge-with-markers":
      return "可合并的文本遇到重叠修改时，写入 LOCAL 和 REMOTE 冲突标记，并把两侧内容一起同步。无法合并时保留冲突副本。";
    case "local-wins":
      return "双方修改同一文件时，使用本地版本覆盖云端文件。";
    case "remote-wins":
      return "双方修改同一文件时，使用云端版本覆盖本地文件。";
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
