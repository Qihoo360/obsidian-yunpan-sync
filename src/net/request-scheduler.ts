export function isRateLimitError(error: unknown): boolean {
  const value = error instanceof Error ? error.message : String(error);
  return /request\s+frequently|too many requests|请求(?:过于)?频繁|HTTP[^\d]*429/i.test(value);
}

/** Shared by one account's OpenAPI and Store clients. File bodies keep their own slots. */
export class RequestScheduler {
  private tail: Promise<void> = Promise.resolve();
  private readonly downloadLookups = new Set<Promise<void>>();
  private nextStart = 0;
  private cooldownUntil = 0;
  private limitAttempt = 0;
  private lastLimitAt = 0;

  constructor(private readonly interval = 200) {}

  async wait(check: () => void = () => undefined): Promise<void> {
    while (Date.now() < this.cooldownUntil) {
      check();
      await new Promise(resolve => window.setTimeout(resolve, Math.min(100, this.cooldownUntil - Date.now())));
    }
    check();
  }

  coolDown(attempt: number): void {
    if (Date.now() - this.lastLimitAt > 60_000) this.limitAttempt = 0;
    this.lastLimitAt = Date.now();
    const exponent = Math.max(attempt, this.limitAttempt);
    this.limitAttempt = Math.min(5, exponent + 1);
    this.cooldownUntil = Math.max(this.cooldownUntil,
      Date.now() + Math.min(30_000, 1000 * 2 ** exponent) + Math.floor(Math.random() * 250));
  }

  async metadata<T>(request: () => Promise<T>, check: () => void = () => undefined,
    kind: "serial" | "download" = "serial"): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      // Reserve starts in FIFO order. Only independent download lookups may
      // overlap. One limit (including one from Store) restores the original
      // serial pacing for a minute across this account.
      while (true) {
        check();
        const now = Date.now();
        const delay = Math.max(this.nextStart, this.cooldownUntil) - now;
        if (delay > 0) {
          await new Promise(resolve => window.setTimeout(resolve, Math.min(100, delay)));
          continue;
        }
        const parallel = kind === "download" && (!this.limitAttempt || now - this.lastLimitAt >= 60_000);
        if (this.downloadLookups.size >= (parallel ? 3 : 1)) {
          await Promise.race(this.downloadLookups);
          continue; // Recheck cooldown and cancellation after every wait.
        }
        this.nextStart = now + (parallel ? Math.min(50, this.interval) : this.interval);
        if (!parallel) return await request();
        const result = request();
        const remove = () => { this.downloadLookups.delete(done); };
        const done = result.then(remove, remove);
        this.downloadLookups.add(done);
        // Let the next lookup reserve its slot while this response is in flight.
        return result;
      }
    } finally { release(); }
  }
}
