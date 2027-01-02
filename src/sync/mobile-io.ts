import type { SyncSnapshot } from "../domain/planner.js";

type FileTimes = { size: number; ctime: number; mtime: number };
type Verified = FileTimes & { path: string; hash: string; at: number };
const MAX_AGE = 10 * 60_000;
const MAX_FILES = 20_000;

function key(path: string): string { return path.normalize("NFC").toLocaleLowerCase("en-US"); }

/** Never persist a mobile adapter's timestamps as a content guarantee. This
 * cache is only a scan hint, and is bypassed before destructive operations. */
export class MobileScanCache {
  private readonly verified = new Map<string, Verified>();
  private generation = 0;

  get revision(): number { return this.generation; }

  invalidate(path?: string): void {
    this.generation++;
    if (path === undefined) { this.verified.clear(); return; }
    this.verified.delete(key(path));
  }

  read(path: string, stat: FileTimes): SyncSnapshot | undefined {
    const entry = this.verified.get(key(path));
    if (!entry || entry.path !== path) return;
    const age = Date.now() - entry.at;
    if (age < 0 || age >= MAX_AGE || stat.ctime !== entry.ctime || stat.mtime !== entry.mtime || stat.size !== entry.size) {
      this.verified.delete(key(path));
      return;
    }
    return { kind: "file", size: stat.size, mtime: stat.mtime, hash: entry.hash };
  }

  remember(path: string, stat: FileTimes, hash: string, revision: number): void {
    if (revision !== this.generation || !hash || !Number.isFinite(stat.ctime) || stat.ctime <= 0 ||
      !Number.isFinite(stat.mtime) || stat.mtime <= 0 || !Number.isSafeInteger(stat.size) || stat.size < 0) return;
    if (this.verified.size >= MAX_FILES) this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(key(path), { path, size: stat.size, mtime: stat.mtime, ctime: stat.ctime, hash, at: Date.now() });
  }
}

/** Keep all five slots for small files. A single file over budget can still run by itself. */
export class MobileTransferBudget {
  private inUse = 0;
  private readonly pending: Array<{ bytes: number; start: () => void }> = [];
  constructor(private readonly budget = 48 * 1024 * 1024) {}

  private dispatch(): void {
    while (this.pending.length && this.inUse + this.pending[0]!.bytes <= this.budget) {
      const next = this.pending.shift()!;
      this.inUse += next.bytes;
      next.start();
    }
  }

  async run(size: number, transfer: () => Promise<void>): Promise<void> {
    const bytes = Number.isFinite(size) ? Math.min(this.budget, Math.max(1, size)) : this.budget;
    await new Promise<void>(start => { this.pending.push({ bytes, start }); this.dispatch(); });
    try { await transfer(); }
    finally { this.inUse -= bytes; this.dispatch(); }
  }
}
