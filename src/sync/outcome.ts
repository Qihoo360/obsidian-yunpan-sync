export const SYNC_COMPLETED_MESSAGE = "同步完成";
export const SYNC_UNCHANGED_MESSAGE = "已是最新";
const SCOPED_UNCHANGED_MESSAGE = "参与同步的文件已是最新";

export function syncCompletionMessage(appliedChanges: number, skipped = 0, excluded = 0): string {
  if (!appliedChanges && !skipped && !excluded) return SYNC_UNCHANGED_MESSAGE;
  const parts = [appliedChanges || skipped ? SYNC_COMPLETED_MESSAGE : SCOPED_UNCHANGED_MESSAGE];
  if (excluded > 0) parts.push(`按规则排除 ${excluded} 项`);
  if (skipped > 0) parts.push(`已跳过 ${skipped} 个文件`);
  return parts.join("，");
}

export function isSuccessfulSyncMessage(message: string): boolean {
  return message === SYNC_UNCHANGED_MESSAGE ||
    /^(?:参与同步的文件已是最新，按规则排除 \d+ 项|同步完成(?:，按规则排除 \d+ 项)?(?:，已跳过 \d+ 个文件)?)$/u.test(message);
}

export function completionNotice(message: string): string {
  if (message === SYNC_UNCHANGED_MESSAGE) return "本地与云端已是最新";
  if (message !== SYNC_COMPLETED_MESSAGE && isSuccessfulSyncMessage(message)) return message;
  return "360AI 云盘同步完成";
}
