import { BLOCK_BATCH_SIZE, type SyncDatabase, type TransferBlock, type ScanSummary } from "./database.js";
import type { SnapshotFiles } from "./snapshot-files.js";
import { StorageError } from "./errors.js";

const MAX_BYTES = 16 * 1024;

// The main snapshot owns all sessions, tickets, paths and bindings. A journal
// may add block receipts or the most recent successful no-change scan.
function valid(block: TransferBlock): boolean {
  if (!block || typeof block.taskId !== "string" || !block.taskId || block.taskId.length > 256 ||
      !Number.isSafeInteger(block.index)) return false;
  if (block.kind === "upload") return block.index >= 1;
  return block.kind === "download" && block.index >= 0 && Number.isSafeInteger(block.size) && block.size >= 0 &&
    typeof block.hash === "string" && /^[a-f0-9]{64}$/.test(block.hash);
}

function validSummary(value: ScanSummary): boolean {
  if (!Number.isSafeInteger(value?.at) || value.at < 0 || !value.diagnostics || typeof value.diagnostics !== "object") return false;
  const counters = value.diagnostics as Record<string, unknown>;
  const valid = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!valid(counters.startedAt) || !valid(counters.durationMs)) return false;
  return Object.entries(counters).every(([name, count]) => name === "stages"
    ? !!count && typeof count === "object" && Object.values(count).every(valid) : valid(count));
}

async function checksum(key: string, data: readonly TransferBlock[] | ScanSummary): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify([key, data]));
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

export class BlockJournal {
  private present = false;
  constructor(private readonly files: SnapshotFiles) {}

  async restore(database?: SyncDatabase): Promise<void> {
    const { path } = this.files;
    let bytes = await this.files.read(path, MAX_BYTES);
    if (!bytes) {
      // On mobile, replacement can be interrupted after moving the old file.
      bytes = await this.files.read(path + ".backup", MAX_BYTES);
      if (bytes && database) await this.files.rename(path + ".backup", path);
    }
    if (!bytes) return;
    if (!database) throw new StorageError("corrupt", "Transfer progress without a database");
    this.present = true;
    const key = database.progressKey();
    if (!key || bytes.length > MAX_BYTES) return;
    let entry: { blocks?: TransferBlock[]; summary?: ScanSummary; checksum: string };
    try { entry = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return; }
    if (entry?.summary) {
      if (!entry.blocks && validSummary(entry.summary) && entry.checksum === await checksum(key, entry.summary)) {
        database.recordScanSummary(entry.summary);
      }
      return;
    }
    const blocks = entry?.blocks;
    if (!Array.isArray(blocks) || !blocks.length || blocks.length >= BLOCK_BATCH_SIZE ||
        !blocks.every(valid) || entry.checksum !== await checksum(key, blocks)) return;
    // Validate the entire batch before applying any of it. Cached download
    // bytes are still length- and SHA-256-checked by DownloadCache.read.
    if (!blocks.every(block => database.hasBlockSession(block))) return;
    database.transaction(() => {
      for (const block of blocks) {
        if (block.kind === "upload") database.completeTransferBlock(block.taskId, block.index);
        else database.saveDownloadBlock(block.taskId, block.index, block.hash, block.size);
      }
    });
  }

  check(): Promise<void> { return this.files.check(!this.present); }

  async write(key: string, blocks: readonly TransferBlock[], main: SnapshotFiles): Promise<boolean> {
    if (!blocks.every(valid)) return false;
    return this.replace({ blocks, checksum: await checksum(key, blocks) }, main);
  }

  async writeSummary(key: string, summary: ScanSummary, main: SnapshotFiles): Promise<boolean> {
    if (!validSummary(summary)) return false;
    return this.replace({ summary, checksum: await checksum(key, summary) }, main);
  }

  private async replace(record: object, main: SnapshotFiles): Promise<boolean> {
    const bytes = new TextEncoder().encode(JSON.stringify(record));
    if (bytes.length > MAX_BYTES) return false;
    this.present = true;
    await this.files.replace(bytes, () => main.check());
    return true;
  }

  async compact(): Promise<void> {
    // A newer snapshot no longer accepts the previous checksum, even if
    // cleanup is interrupted. Never replay a committed task on cleanup failure.
    if (!this.present) return;
    await this.files.discard().catch(() => undefined);
    this.present = false;
  }
}
