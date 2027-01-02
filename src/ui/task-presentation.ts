import type { PlannedChange } from "../sync/task-policy.js";
import type { SyncTask } from "../storage/database.js";
import { classifySyncError } from "../sync/error-guidance.js";

const OPERATION_LABELS: Record<SyncTask["kind"], string> = {
  upload: "上传",
  download: "下载",
  mkdir: "新建目录",
  recycle: "删除",
  rename: "重命名",
  move: "移动",
  "local-rename": "重命名",
};

export interface FailedTaskPresentation {
  action: string;
  path: string;
  detail: string;
  retryTaskId: string;
}

export function taskOperationLabel(kind: SyncTask["kind"]): string {
  return OPERATION_LABELS[kind];
}

export function taskActionLabel(task: SyncTask): string {
  const change = (task.payload ?? {}) as PlannedChange;
  if (change.mergeTarget) return "合并后回写云端原件，或上传冲突副本";
  if (change.conflict) {
    if (!change.local) return "获取云端版本";
    if (change.mayMerge) return "尝试合并，必要时保留副本";
    return change.remoteDeleted ? "保留本地副本并上传" : "保留本地副本并获取云端版本";
  }
  if (change.remoteDeleted) return change.local?.kind === "directory" ? "删除本地目录" : "删除本地文件";
  if (task.kind === "recycle") return change.remote?.kind === "directory" ? "删除云端目录及内容" : "删除云端文件";
  if (task.kind === "download" && change.local) {
    return change.remote?.kind === "directory" ? "用云端目录替换本地文件"
      : change.local.kind === "directory" ? "用云端文件替换本地目录及内容" : "覆盖本地文件";
  }
  if (task.kind === "upload" && change.remote) {
    return change.remote.kind === "directory" ? "用本地文件替换云端目录及内容" : "覆盖云端文件";
  }
  if (task.kind === "mkdir" && change.remote) return "用本地目录替换云端文件";
  if (task.kind === "local-rename") return "本地改名或移动";
  if (task.kind === "rename") return "云端改名";
  if (task.kind === "move") return "云端移动";
  return taskOperationLabel(task.kind);
}

export function failedTaskPresentation(task: SyncTask): FailedTaskPresentation {
  return {
    action: taskActionLabel(task),
    path: task.path,
    detail: classifySyncError(task.lastError ?? "同步失败").detail,
    retryTaskId: task.id,
  };
}
