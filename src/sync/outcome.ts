export const SYNC_COMPLETED_MESSAGE = "同步完成";
export const SYNC_UNCHANGED_MESSAGE = "已是最新";

export function syncCompletionMessage(appliedChanges: number, skipped = 0): string {
  if (skipped > 0) return `同步完成，已跳过 ${skipped} 个文件`;
  return appliedChanges > 0 ? SYNC_COMPLETED_MESSAGE : SYNC_UNCHANGED_MESSAGE;
}

export function isSuccessfulSyncMessage(message: string): boolean {
  return message === SYNC_COMPLETED_MESSAGE || message === SYNC_UNCHANGED_MESSAGE || /^同步完成，已跳过 \d+ 个文件$/u.test(message);
}

export function completionNotice(message: string): string {
  if (message === SYNC_UNCHANGED_MESSAGE) return "本地与云端已是最新";
  if (/^同步完成，已跳过 \d+ 个文件$/u.test(message)) return message;
  return "360AI 云盘同步完成";
}
