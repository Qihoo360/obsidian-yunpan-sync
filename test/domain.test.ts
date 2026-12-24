import { describe, expect, it } from "vitest";
import { buildConflictPath, explainIgnoredPath, normalizeFilterPath, normalizeRemoteRoot, normalizeVaultPath, remoteToFilterPath, remoteToVaultPath, shouldIgnorePath,
  validateWindowsPathSegment, WindowsPathError, mayIncludeDescendant, compilePathFilter } from "../src/domain/paths.js";
import { planThreeWay } from "../src/domain/planner.js";
import { createOpenApiSign } from "../src/net/signing.js";
import { assertStoreUrl } from "../src/net/store-url.js";

describe("sync domain contracts", () => {
  it("excludes Obsidian and temporary state", () => {
    expect(shouldIgnorePath(".obsidian/plugins/x/data.json")).toBe(true);
    expect(shouldIgnorePath("notes/a.md~")).toBe(true);
    expect(shouldIgnorePath("notes/a.md")).toBe(false);
    expect(shouldIgnorePath(".obsidian/app.json", { syncObsidianConfig: true })).toBe(false);
    expect(shouldIgnorePath(".obsidian/plugins/yunpan-sync/data.json", { syncObsidianConfig: true })).toBe(true);
    expect(shouldIgnorePath(".obsidian/plugins/obsidian-yunpan-sync/sync.sqlite", { syncObsidianConfig: true })).toBe(true);
    expect(shouldIgnorePath("notes/a.log", { excludedExtensions: [".log"] })).toBe(true);
    expect(shouldIgnorePath("notes/a.md", { excludedExtensions: ["log"] })).toBe(false);
    expect(shouldIgnorePath("notes/.DS_Store", { filterRules: [] })).toBe(false);
    expect(shouldIgnorePath(".trash/recovered.md", { filterRules: [] })).toBe(false);
  });

  it("applies ordered path filter rules with glob and case controls", () => {
    const filterRules = [
      { id: "git", enabled: true, pattern: "**/.git", caseSensitive: false },
      { id: "tmp", enabled: true, pattern: "**/*.tmp", caseSensitive: false },
      { id: "pdf", enabled: true, pattern: "Private/*.PDF", caseSensitive: true },
      { id: "off", enabled: false, pattern: "**/*.md", caseSensitive: false },
    ];

    expect(shouldIgnorePath("project/.git/config", { filterRules })).toBe(true);
    expect(shouldIgnorePath("draft/cache.TMP", { filterRules })).toBe(true);
    expect(shouldIgnorePath("Private/report.PDF", { filterRules })).toBe(true);
    expect(shouldIgnorePath("private/report.pdf", { filterRules })).toBe(false);
    expect(shouldIgnorePath("notes/readme.md", { filterRules })).toBe(false);
    expect(explainIgnoredPath("project/.git/config", { filterRules })).toBe("命中排除规则：**/.git");
    expect(explainIgnoredPath("draft/cache.TMP", { filterRules })).toBe("命中排除规则：**/*.tmp");
  });

  it("explains built-in exclusions and hides the root as an internal path", () => {
    expect(explainIgnoredPath("/")).toBe("根目录不参与同步");
    expect(explainIgnoredPath("notes/file.log", { excludedExtensions: [".log"] })).toBe("命中扩展名排除规则：*.log");
    expect(explainIgnoredPath(".obsidian/app.json")).toBe("Obsidian 配置目录未开启同步");
    expect(explainIgnoredPath("notes/file.md~")).toBe("同步临时文件");
  });

  it("uses the last matching include or exclude rule", () => {
    const rules = [
      { id: "all", enabled: true, pattern: "Private/**", action: "exclude" as const, caseSensitive: false },
      { id: "keep", enabled: true, pattern: "Private/keep/**", action: "include" as const, caseSensitive: false },
      { id: "again", enabled: true, pattern: "**/*.secret", action: "exclude" as const, caseSensitive: false },
    ];
    expect(shouldIgnorePath("Private/drop.md", { filterRules: rules })).toBe(true);
    expect(shouldIgnorePath("Private/keep/readme.md", { filterRules: rules })).toBe(false);
    expect(shouldIgnorePath("Private/keep/password.secret", { filterRules: rules })).toBe(true);
    expect(shouldIgnorePath("Public/readme.md", { filterRules: rules })).toBe(false);
  });

  it.each([true, false])("only traverses excluded parents that may contain an included case variant (caseSensitive=%s)", caseSensitive => {
    const filter = compilePathFilter({ filterRules: [
      { id: "exclude", enabled: true, action: "exclude", pattern: "Private", caseSensitive: false },
      { id: "include", enabled: true, action: "include", pattern: "private/keep/**", caseSensitive },
    ] });
    expect(shouldIgnorePath("Private/KEEP/note.md", filter)).toBe(caseSensitive);
    expect(mayIncludeDescendant("Private", filter)).toBe(!caseSensitive);
    expect(mayIncludeDescendant("Private/KEEP", filter)).toBe(!caseSensitive);
    expect(mayIncludeDescendant("Private/drop", filter)).toBe(false);
    expect(mayIncludeDescendant(".obsidian", filter)).toBe(false);
    expect(mayIncludeDescendant("Private/.yunpan-sync-test.part", filter)).toBe(false);
  });

  it("normalizes a bound remote root", () => {
    expect(normalizeRemoteRoot("Obsidian\\Work")).toBe("/Obsidian/Work/");
    expect(() => normalizeRemoteRoot("../../escape")).toThrow();
    expect(() => remoteToVaultPath("/Obsidian/", "/Obsidian/bad:name.md")).toThrow();
  });

  it.each(["CON", "CON.txt", "COM1.md", "LPT9"])("rejects Windows reserved device names: %s", (name) => {
    expect(() => normalizeVaultPath(`notes/${name}`)).toThrow(WindowsPathError);
  });

  it.each(["notes/readme ", "notes/readme."])("rejects Windows trailing spaces and dots: %s", (path) => {
    expect(() => normalizeVaultPath(path)).toThrow(WindowsPathError);
  });

  it("rejects an overlong Windows path segment and normalizes Unicode", () => {
    expect(normalizeVaultPath("x".repeat(210))).toBe("x".repeat(210));
    expect(normalizeVaultPath("x".repeat(255))).toBe("x".repeat(255));
    expect(() => normalizeVaultPath("x".repeat(256))).toThrow(/255/);
    expect(normalizeVaultPath("cafe\u0301.md")).toBe("café.md");
  });

  it.each(["\\", "/", ":", "*", "?", "\"", "<", ">", "|"])(
    "rejects the ASCII filename character: %s",
    (character) => {
      try { validateWindowsPathSegment(`note${character}name.md`); }
      catch (error) {
        expect(error).toBeInstanceOf(WindowsPathError);
        expect((error as WindowsPathError).characters).toEqual([character]);
        return;
      }
      throw new Error("expected WindowsPathError");
    },
  );

  it("reports all distinct invalid filename characters in source order", () => {
    expect(() => validateWindowsPathSegment("backup!@<>!?.md")).toThrowError(
      expect.objectContaining({ characters: ["<", ">", "?"] }),
    );
  });

  it.each(["😀", "🇨🇳", "1️⃣"])("rejects emoji filename sequences: %s", (emoji) => {
    expect(() => normalizeVaultPath(`notes/${emoji}.md`)).toThrowError(
      expect.objectContaining({ issue: "emoji", message: "360AI 云盘暂不支持包含 emoji 的文件名", characters: [emoji] }),
    );
  });

  it("accepts portable Chinese punctuation", () => {
    expect(normalizeVaultPath("notes/！@#￥%……&.md")).toBe("notes/！@#￥%……&.md");
  });

  it("normalizes remote roots and vault paths to NFC before comparison", () => {
    expect(normalizeRemoteRoot("/cafe\u0301")).toBe("/café/");
    expect(remoteToVaultPath("/Obsidian/cafe\u0301/", "/Obsidian/café/Notes.md")).toBe("Notes.md");
    expect(remoteToVaultPath("/Obsidian/AA/", "/obsidian/aa/Notes.md")).toBe("Notes.md");
  });

  it("keeps folder dots in the stem and uses collision sequences within the segment limit", () => {
    const at = new Date(2026, 11, 4, 23, 13);
    const folder = buildConflictPath("笔记.v1", "电脑", at, 0, "directory");
    expect(folder).toMatch(/^笔记\.v1 \(冲突文件夹-电脑-20261204-231300\)$/);
    const path = "子目录/" + "长".repeat(84) + ".md";
    const first = buildConflictPath(path, "我的电脑", at, 0);
    const second = buildConflictPath(path, "我的电脑", at, 1);
    expect(first).not.toBe(second);
    expect(second).toMatch(/-1\)\.md$/);
    for (const candidate of [first, second]) {
      expect(() => normalizeVaultPath(candidate)).not.toThrow();
      expect(candidate.split("/").at(-1)!.length).toBeLessThanOrEqual(255);
    }
  });

  it("plans all primary three-way outcomes", () => {
    const same = { hash: "a", size: 1, mtime: 1, kind: "file" as const };
    const changed = { hash: "b", size: 1, mtime: 2, kind: "file" as const };
    expect(planThreeWay(undefined, same, undefined).action).toBe("upload");
    expect(planThreeWay(undefined, undefined, same).action).toBe("download");
    expect(planThreeWay(same, changed, same).action).toBe("upload");
    expect(planThreeWay(same, same, changed).action).toBe("download");
    expect(planThreeWay(same, changed, changed).action).toBe("none");
    expect(planThreeWay(same, undefined, same).action).toBe("delete-remote");
    expect(planThreeWay(same, same, undefined).action).toBe("delete-local");
  });

  it("applies directional and overwrite strategies in the planner", () => {
    const base = { hash: "base", size: 4, mtime: 1, kind: "file" as const };
    const local = { hash: "local", size: 5, mtime: 2, kind: "file" as const };
    const remote = { hash: "remote", size: 6, mtime: 3, kind: "file" as const };
    expect(planThreeWay(base, base, remote, { syncStrategy: "send-only", conflictStrategy: "clean-merge" }).action).toBe("none");
    expect(planThreeWay(base, local, base, { syncStrategy: "receive-only", conflictStrategy: "clean-merge" }).action).toBe("none");
    expect(planThreeWay(base, undefined, remote, { syncStrategy: "send-only-overwrite-remote", conflictStrategy: "remote-wins" }).action).toBe("delete-remote");
    expect(planThreeWay(base, local, undefined, { syncStrategy: "receive-only-restore-local", conflictStrategy: "local-wins" }).action).toBe("delete-local");
    expect(planThreeWay(base, local, remote, { syncStrategy: "two-way", conflictStrategy: "remote-wins" }))
      .toMatchObject({ action: "conflict", resolution: "remote-wins" });
  });

  it("creates stable unique conflict names", () => {
    const at = new Date("2026-10-20T01:02:03Z");
    const localStamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(at.getDate()).padStart(2, "0")}-${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}${String(at.getSeconds()).padStart(2, "0")}`;
    expect(buildConflictPath("docs/a.md", "Mac", at, 0))
      .toBe(`docs/a (冲突文件-Mac-${localStamp}).md`);
    expect(buildConflictPath("docs/a.md", "Mac", at, 2))
      .toBe(`docs/a (冲突文件-Mac-${localStamp}-2).md`);
  });

  it("matches PHP-style OpenAPI signing", () => {
    expect(createOpenApiSign({ method: "Incr.getBgsp", qid: "12", access_token: "a b" }, "secret"))
      .toBe("88e05fb396dd2ba73c714c38e1a67a52");
  });

  it("normalizes invalid remote names for exact filter matching without local validation", () => {
    const longName = "文".repeat(86) + ".md";
    expect(normalizeFilterPath(`/folder/${longName}`)).toBe(`folder/${longName}`);
    expect(remoteToFilterPath("/Obsidian/", `/Obsidian/${longName}`)).toBe(longName);
    expect(remoteToFilterPath("/Obsidian/", `/obsidian/${longName}`)).toBe(longName);
  });

  it("accepts only approved HTTPS Store endpoints", () => {
    expect(assertStoreUrl("https://dl117.yunpan.360.cn/intf.php").hostname)
      .toBe("dl117.yunpan.360.cn");
    expect(assertStoreUrl("up117.yunpan.360.cn").toString())
      .toBe("https://up117.yunpan.360.cn/intf.php");
    expect(() => assertStoreUrl("http://127.0.0.1/intf.php")).toThrow();
    expect(() => assertStoreUrl("https://evil.example/intf.php")).toThrow();
  });
});
