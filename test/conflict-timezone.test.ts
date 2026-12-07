import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";

// Execute the real formatter in isolated processes so TZ changes cannot affect other tests.
const source = transformSync(readFileSync(new URL("../src/domain/paths.ts", import.meta.url), "utf8"),
  { loader: "ts", format: "esm" }).code.replace('import * as obsidian from "obsidian";', 'const obsidian = { Platform: { isAndroidApp: false } };');

describe("conflict filenames in the device timezone", () => {
  it.each([
    ["Asia/Shanghai", "2026-12-04T15:13:14Z", "20261204-231314"],
    ["UTC", "2026-12-04T15:13:14Z", "20261204-151314"],
    ["America/Los_Angeles", "2026-12-04T15:13:14Z", "20261204-071314"],
    ["America/Los_Angeles", "2026-12-04T01:13:14Z", "20261203-171314"],
  ])("formats %s at %s using local wall time", (timezone, instant, stamp) => {
    const script = `${source}\nconsole.log(buildConflictPath("docs/a.md", "Tablet-abc123", new Date(${JSON.stringify(instant)}), 2));`;
    const result = execFileSync(process.execPath, ["--input-type=module", "-e", script],
      { env: { ...process.env, TZ: timezone }, encoding: "utf8" }).trim();
    expect(result).toBe(`docs/a (冲突文件-Tablet-abc123-${stamp}-2).md`);
  });
});
