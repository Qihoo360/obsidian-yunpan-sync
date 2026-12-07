import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { buildConflictName, buildConflictPath, normalizeVaultPath } from "../src/domain/paths.js";
import { SyncDatabase } from "../src/storage/database.js";

const at = new Date(2026, 11, 4, 15, 45, 24);
function expectPortable(path: string): void {
  const name = path.split("/").at(-1)!;
  expect(name.length).toBeLessThanOrEqual(255);
  expect(normalizeVaultPath(path)).toBe(path);
}

describe("Chinese conflict names and length budgets", () => {
  it.each(["a".repeat(255), "长".repeat(240) + ".v1"])("budgets the longer directory label without treating dots as extensions: %s", path => {
    const result = buildConflictName(path, "工作电脑", at, 9999, "directory");
    expect(result.nameShortened).toBe(true);
    expectPortable(result.path);
    expect(result.path).toContain(" (冲突文件夹-工作电脑-20261204-154524-9999)");
    expect(result.path.endsWith(")")).toBe(true);
    if (path.endsWith(".v1")) expect(result.path).toMatch(/\.v1~[a-f0-9]{8} \(/);
  });

  it("labels the local kind and retains folder dots, dotfiles and compound archive extensions", () => {
    expect(buildConflictName("docs/方案.md", "工作Mac", at, 0)).toEqual({
      path: "docs/方案 (冲突文件-工作Mac-20261204-154524).md", nameShortened: false,
    });
    expect(buildConflictPath("资料.v1", "电脑", at, 0, "directory"))
      .toBe("资料.v1 (冲突文件夹-电脑-20261204-154524)");
    expect(buildConflictPath(".env", "电脑", at, 0)).toBe(".env (冲突文件-电脑-20261204-154524)");
    expect(buildConflictPath("archive.tar.gz", "电脑", at, 0)).toBe("archive (冲突文件-电脑-20261204-154524).tar.gz");
  });

  it.each(["a".repeat(252) + ".md", "长".repeat(240) + ".md", "é".repeat(240) + ".md",
    "开头" + "长".repeat(210) + "最终版.tar.gz"])("shortens a valid long source without exceeding either budget: %s", path => {
    const name = buildConflictName(path, "十五个汉字的设备名称十五个汉字", at, 0);
    expect(name.nameShortened).toBe(true);
    expectPortable(name.path);
    expect(name.path).toMatch(/~[a-f0-9]{8} \(冲突文件-/);
    expect(name.path).toMatch(path.endsWith(".tar.gz") ? /\)\.tar\.gz$/ : /\)\.md$/);
  });

  it("keeps both ends and distinguishes paths that differ only in the removed middle", () => {
    const make = (middle: string) => `开头${"长".repeat(120)}${middle}${"长".repeat(120)}最终版.md`;
    const a = buildConflictName(make("甲"), "电脑", at, 0);
    const b = buildConflictName(make("乙"), "电脑", at, 0);
    expect(a.path).toMatch(/^开头.*~.*最终版~[a-f0-9]{8} \(冲突文件-/);
    expect(a.path).not.toBe(b.path);
    expect(buildConflictName(make("甲"), "电脑", at, 0)).toEqual(a);
    expectPortable(a.path); expectPortable(b.path);
  });

  it.each([0, 1, 9, 10, 99, 100, 9999])("reserves space for sequence %s with a stable path hash", sequence => {
    const path = "名称".repeat(120) + ".md";
    const result = buildConflictName(path, "工作电脑", at, sequence);
    expectPortable(result.path);
    expect(result.path).toContain(`20261204-154524${sequence ? `-${sequence}` : ""}).md`);
    const hash = (name: string) => name.match(/~([a-f0-9]{8}) \(/)![1];
    expect(hash(result.path)).toBe(hash(buildConflictPath(path, "工作电脑", at, 0)));
  });

  it("does not split combining sequences at either cut", () => {
    const result = buildConflictName(`${"x\u0301".repeat(126)}.md`, "电脑", at, 0);
    expect(result.nameShortened).toBe(true);
    const headAndTail = result.path.split(/~[a-f0-9]{8} \(/)[0]!;
    for (const part of headAndTail.split("~")) {
      expect(part).toMatch(/^(?:x\u0301)*$/u);
    }
    expectPortable(result.path);
  });

  it("treats a name fitting exactly at the character limit as complete and hashes only when needed", () => {
    const marker = buildConflictPath("a.md", "电脑", at, 0).slice(1);
    const count = 255 - marker.length;
    const exact = buildConflictName(`${"a".repeat(count)}.md`, "电脑", at, 0);
    expect(exact.path.length).toBeLessThanOrEqual(255);
    expect(exact.nameShortened).toBe(false);
    const over = buildConflictName(`${"a".repeat(count + 1)}.md`, "电脑", at, 0);
    expect(over.nameShortened).toBe(true); expectPortable(over.path);
  });

  it("rejects an already-invalid source and an extension leaving no room for a safe backup", () => {
    expect(() => buildConflictPath("a".repeat(256), "电脑", at, 0)).toThrow("超过 255");
    expect(() => buildConflictPath(`a.${"x".repeat(240)}`, "电脑", at, 0)).toThrow("扩展名与冲突后缀");
  });
});

describe("durable conflict naming metadata", () => {
  it("migrates old English records without renaming paths or losing resolution state", async () => {
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database();
    raw.run(`CREATE TABLE conflicts (id INTEGER PRIMARY KEY AUTOINCREMENT, original_path TEXT NOT NULL,
      conflict_path TEXT NOT NULL, created_at INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0);
      INSERT INTO conflicts VALUES (7,'docs/a.md','docs/a (conflict-PC).md',123,0);
      INSERT INTO conflicts VALUES (8,'docs/b.md','docs/b (conflict-PC).md',124,1);
      PRAGMA user_version=1;`);
    const db = new SyncDatabase(raw);
    expect(db.listUnresolvedConflicts()).toEqual([{ id: 7, originalPath: "docs/a.md",
      conflictPath: "docs/a (conflict-PC).md", createdAt: 123 }]);
    expect(raw.exec("SELECT resolved FROM conflicts WHERE id=8")[0]!.values).toEqual([[1]]);
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    expect(reopened.listUnresolvedConflicts()).toEqual(db.listUnresolvedConflicts());
  });

  it("persists full original paths and metadata across reopen without duplicating recovered records", async () => {
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const db = new SyncDatabase(new SQL.Database());
    const original = "目录/" + "长".repeat(84) + ".md";
    const name = buildConflictName(original, "工作Mac", at, 0);
    const metadata = { kind: "file" as const, deviceName: "工作Mac", namedAt: at.getTime(), nameShortened: true };
    db.recordConflict(original, name.path, metadata);
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recordConflict(original, name.path, { deviceName: "另一台设备" });
    expect(reopened.listUnresolvedConflicts()).toEqual([expect.objectContaining({
      ...metadata, originalPath: original, conflictPath: name.path,
    })]);
  });
});
