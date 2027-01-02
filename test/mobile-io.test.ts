import { describe, expect, it, vi } from "vitest";
import { MobileScanCache, MobileTransferBudget } from "../src/sync/mobile-io.js";

describe("mobile scan hints", () => {
  it("invalidates on expiry, clock rollback, missing timestamps or a change during scanning", () => {
    const cache = new MobileScanCache();
    const stat = { size: 42, ctime: 7, mtime: 9 };
    const now = vi.spyOn(Date, "now").mockReturnValue(123);
    try {
      cache.remember("file", stat, "abc", cache.revision);
      expect(cache.read("file", stat)?.hash).toBe("abc");
      expect(cache.read("FILE", stat)).toBeUndefined();
      now.mockReturnValue(122);
      expect(cache.read("file", stat)).toBeUndefined();
      cache.remember("file", stat, "abc", cache.revision);
      now.mockReturnValue(600_122);
      expect(cache.read("file", stat)).toBeUndefined();
      const revision = cache.revision;
      cache.invalidate("file");
      cache.remember("file", stat, "abc", revision);
      expect(cache.read("file", stat)).toBeUndefined();
      cache.remember("file", { ...stat, ctime: 0 }, "abc", cache.revision);
      expect(cache.read("file", { ...stat, ctime: 0 })).toBeUndefined();
      cache.remember("file", stat, "abc", cache.revision);
      expect(cache.read("file", { ...stat, ctime: 8 })).toBeUndefined();
    } finally { now.mockRestore(); }
  });

  it("limits concurrent bytes, allows one oversized file and releases the slot after failure", async () => {
    const budget = new MobileTransferBudget(48);
    let active = 0;
    let peak = 0;
    const overlap: number[] = [];
    const results = await Promise.allSettled([16, 32, 75, 24, 24].map((bytes, i) => budget.run(bytes, async () => {
      active += bytes;
      peak = Math.max(peak, active);
      overlap.push(active);
      await Promise.resolve();
      active -= bytes;
      if (i === 2) throw new Error("interrupted");
    })));
    expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(peak).toBe(75);
    expect(overlap).toEqual([16, 48, 75, 24, 48]);
  });
});
