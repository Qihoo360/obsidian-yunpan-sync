/** A local source or target no longer matches the snapshot used for this task. */
export class StaleTaskError extends Error {
  constructor(message: string) { super(message); this.name = "StaleTaskError"; }
}

/** Limit missing-file detection to local reads. Remote and storage errors must
 * never be mistaken for an edit or a deletion. */
export async function readLocal<T>(path: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" ||
      (error instanceof Error && (error.name === "NotFoundError" ||
        /\b(?:ENOENT|ENOTDIR|EISDIR|no such file|file not found|missing file)\b/i.test(error.message)))) {
      throw new StaleTaskError("同步期间本地文件已被移动或替换：" + path);
    }
    throw error;
  }
}
