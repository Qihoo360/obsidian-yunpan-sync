import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import initSqlJs from "sql.js";
import { Platform } from "obsidian";

vi.mock("sql.js/dist/sql-wasm.wasm", () => ({
  default: new Uint8Array(readFileSync("node_modules/sql.js/dist/sql-wasm.wasm")),
}));

import { DatabasePersistence } from "../src/storage/persistence.js";
import * as fileIO from "../src/transfer/file-io.js";
import { UploadMachine } from "../src/transfer/upload.js";
import { DownloadCache } from "../src/transfer/download-cache.js";

class MemoryAdapter {
  readonly files = new Map<string, Uint8Array>();
  failReplacement = false;
  activeWrites = 0;
  peakWrites = 0;
  writes = 0;

  async exists(path: string): Promise<boolean> { return this.files.has(path); }
  async stat(path: string) {
    const file = this.files.get(path);
    return file ? { type: "file", size: file.byteLength } : null;
  }
  async readBinary(path: string): Promise<ArrayBuffer> {
    const value = this.files.get(path);
    if (!value) throw new Error(`missing ${path}`);
    return value.slice().buffer;
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.writes++;
    this.activeWrites++;
    this.peakWrites = Math.max(this.peakWrites, this.activeWrites);
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.files.set(path, new Uint8Array(data));
    this.activeWrites--;
  }
  async remove(path: string): Promise<void> { this.files.delete(path); }
  async rename(source: string, destination: string): Promise<void> {
    if (this.failReplacement && source.endsWith(".tmp") && destination.endsWith("sync.sqlite")) {
      this.failReplacement = false;
      throw new Error("replacement failed");
    }
    const value = this.files.get(source);
    if (!value) throw new Error(`missing ${source}`);
    this.files.set(destination, value);
    this.files.delete(source);
  }
}

const dir = ".obsidian/plugins/yunpan-sync";
const main = dir + "/sync.sqlite";
const tmp = main + ".tmp";
const backup = main + ".backup";
const progress = main + ".progress";
const session = { tid: "session", endpoint: "https://up1.yunpan.360.cn/intf.php", ticket: "private-ticket", fileHash: "hash" };
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  Platform.isDesktopApp = true;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function snapshot(lastSuccess: number) {
  const adapter = new MemoryAdapter();
  const p = await DatabasePersistence.open(adapter as never, dir);
  p.database.setLastSuccessfulSync(lastSuccess);
  p.database.confirmBinding("account");
  p.database.enqueue({ id: "unfinished", kind: "upload", path: "note.md", payload: {} });
  const bytes = p.database.export().slice();
  p.database.close();
  return bytes;
}

describe("snapshot recovery", () => {
  it("compacts legacy attachment bases once, keeping text, sync metadata and unfinished work", async () => {
    const adapter = new MemoryAdapter();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(await snapshot(7));
    raw.run("DELETE FROM sync_state WHERE key='text_bases_v1'");
    raw.run("INSERT INTO sync_base VALUES('image.PNG','2','photo',2097152,1,'file',3)");
    raw.run("INSERT INTO sync_base_content VALUES('image.PNG','photo',zeroblob(2097152))");
    raw.run("INSERT INTO sync_base_content VALUES('large.md','large',zeroblob(1048577))");
    raw.run("INSERT INTO sync_base_content VALUES('not-text.md','bad',X'FF80'), ('with-nul','bad',X'410042')");
    raw.run("INSERT INTO sync_base_content VALUES('note.md','hash',X'616263')");
    adapter.files.set(main, raw.export().slice());
    raw.close();

    const first = await DatabasePersistence.open(adapter as never, dir);
    expect(first.database.getBase("image.PNG")).toMatchObject({ hash: "photo", size: 2097152, version: 3 });
    for (const path of ["image.PNG", "large.md", "not-text.md", "with-nul"]) {
      expect(first.database.getBaseContent(path)).toBeUndefined();
    }
    expect(first.database.getBaseContent("NOTE.md", "HASH")).toEqual(new TextEncoder().encode("abc"));
    expect(first.database.getLastSuccessfulSync()).toBe(7);
    expect(first.database.listPendingTasks().map(task => task.id)).toEqual(["unfinished"]);
    await first.close();
    expect(adapter.files.get(main)!.byteLength).toBeLessThan(512 * 1024);
    const writes = adapter.writes;
    const second = await DatabasePersistence.open(adapter as never, dir);
    expect(second.database.getBaseContent("note.md")).toEqual(new TextEncoder().encode("abc"));
    await second.close();
    expect(adapter.writes).toBe(writes);
  });

  it("retains a legacy database and its download journal if the first compacted save fails", async () => {
    const adapter = new MemoryAdapter();
    const first = await DatabasePersistence.open(adapter as never, dir);
    first.database.setDownloadState({ taskId: "file", binding: "bound", identity: "same" });
    await first.save();
    const hash = "a".repeat(64);
    first.database.saveDownloadBlock("file", 0, hash, 100);
    await first.save("block");
    expect(adapter.files.has(progress)).toBe(true);
    await first.close(false);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(adapter.files.get(main));
    raw.run("DELETE FROM sync_state WHERE key='text_bases_v1'");
    raw.run("INSERT INTO sync_base_content VALUES('legacy.pdf','old',zeroblob(524288))");
    const previous = raw.export().slice();
    raw.close();
    adapter.files.set(main, previous);
    const migrated = await DatabasePersistence.open(adapter as never, dir);
    expect(migrated.database.downloadBlock("file", 0)).toEqual({ hash, size: 100 });
    adapter.failReplacement = true;
    await expect(migrated.save()).rejects.toThrow();
    await migrated.close(false);
    expect(adapter.files.get(main)).toBe(previous);
    expect(adapter.files.has(progress)).toBe(true);
    const retry = await DatabasePersistence.open(adapter as never, dir);
    expect(retry.database.downloadBlock("file", 0)).toEqual({ hash, size: 100 });
    await retry.close();
    expect(adapter.files.get(main)!.length).toBeLessThan(previous.length / 2);
    const restarted = await DatabasePersistence.open(adapter as never, dir);
    expect(restarted.database.downloadBlock("file", 0)).toEqual({ hash, size: 100 });
    await restarted.close();
  });

  it("persists the required rescan across a second restart before logging in", async () => {
    const adapter = new MemoryAdapter();
    adapter.files.set(backup, await snapshot(7));
    const first = await DatabasePersistence.open(adapter as never, dir);
    await first.close();
    const second = await DatabasePersistence.open(adapter as never, dir);
    expect(second.database.needsReconciliation()).toBe(true);
    second.database.close();
  });

  it("does not replace a newer database with a compatible but stale backup", async () => {
    const adapter = new MemoryAdapter();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(await snapshot(7));
    raw.run("PRAGMA user_version = 99");
    adapter.files.set(main, raw.export().slice());
    raw.close();
    adapter.files.set(backup, await snapshot(5));
    const before = new Map(adapter.files);
    await expect(DatabasePersistence.open(adapter as never, dir)).rejects.toMatchObject({ kind: "version" });
    expect(adapter.files).toEqual(before);
  });

  it("skips a physically intact but incomplete schema without creating empty baseline tables", async () => {
    const adapter = new MemoryAdapter();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(await snapshot(7));
    raw.run("DROP TABLE sync_base");
    adapter.files.set(main, raw.export().slice());
    raw.close();
    adapter.files.set(backup, await snapshot(5));
    const p = await DatabasePersistence.open(adapter as never, dir);
    expect(p.database.getLastSuccessfulSync()).toBe(5);
    expect(p.recovered).toBe(true);
    p.database.close();
  });

  it("opens a restored schema with its version marker missing without adding metadata twice", async () => {
    const adapter = new MemoryAdapter();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(await snapshot(23));
    raw.run("PRAGMA user_version = 0");
    adapter.files.set(backup, raw.export().slice());
    raw.close();
    const p = await DatabasePersistence.open(adapter as never, dir);
    expect(p.database.getLastSuccessfulSync()).toBe(23);
    await p.close();
    const restored = new SQL.Database(adapter.files.get(main));
    expect(restored.exec("PRAGMA user_version")[0]?.values[0]?.[0]).toBe(2);
    restored.close();
  });

  it.each([main, backup, tmp])("loads the first intact snapshot starting at %s", async source => {
    const adapter = new MemoryAdapter();
    const order = [main, backup, tmp];
    for (const path of order.slice(order.indexOf(source))) adapter.files.set(path, await snapshot(order.indexOf(path) + 1));
    const p = await DatabasePersistence.open(adapter as never, dir);
    const expected = order.indexOf(source) + 1;
    expect(p.database.getLastSuccessfulSync()).toBe(expected);
    expect(p.database.isBindingConfirmed("account")).toBe(true);
    expect(p.database.taskCounts().queued).toBe(1);
    expect(adapter.files.has(main)).toBe(true);
    await p.close();
    const reopened = await DatabasePersistence.open(adapter as never, dir);
    expect(reopened.database.getLastSuccessfulSync()).toBe(expected);
    reopened.database.close();
  });

  it("preserves a damaged primary and rejects an empty backup before promoting the temporary file", async () => {
    const adapter = new MemoryAdapter();
    const damaged = await snapshot(5);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(damaged);
    const page = Number(raw.exec("SELECT rootpage FROM sqlite_master WHERE name='tasks'")[0]!.values[0]![0]);
    const pageSize = Number(raw.exec("PRAGMA page_size")[0]!.values[0]![0]);
    raw.close();
    damaged[(page - 1) * pageSize] = 0;
    adapter.files.set(main, damaged);
    adapter.files.set(backup, new Uint8Array());
    adapter.files.set(tmp, await snapshot(42));
    const p = await DatabasePersistence.open(adapter as never, dir);
    expect(p.database.getLastSuccessfulSync()).toBe(42);
    await p.close();
    const archive = [...adapter.files.keys()].find(path => path.startsWith(main + ".corrupt-"));
    expect(adapter.files.get(archive!)).toEqual(damaged);
  });

  it.each([main, backup, tmp])("never initializes an empty database over invalid state at %s", async path => {
    const adapter = new MemoryAdapter();
    adapter.files.set(path, new Uint8Array());
    const original = new Map(adapter.files);
    await expect(DatabasePersistence.open(adapter as never, dir)).rejects.toMatchObject({ kind: "corrupt" });
    expect(adapter.files).toEqual(original);
    expect(adapter.writes).toBe(0);
  });

  it("does not fall back to stale state when the primary cannot be read", async () => {
    const adapter = new MemoryAdapter();
    adapter.files.set(main, await snapshot(2));
    adapter.files.set(backup, await snapshot(1));
    const original = new Map(adapter.files);
    vi.spyOn(adapter, "readBinary").mockRejectedValueOnce(new Error("EACCES"));
    await expect(DatabasePersistence.open(adapter as never, dir)).rejects.toThrow("EACCES");
    expect(adapter.files).toEqual(original);
  });

  it("retains the only good backup if replacement and rollback both fail", async () => {
    const adapter = new MemoryAdapter();
    adapter.files.set(main, await snapshot(3));
    const p = await DatabasePersistence.open(adapter as never, dir);
    p.database.setLastSuccessfulSync(4);
    const rename = adapter.rename.bind(adapter);
    const busy = vi.spyOn(adapter, "rename").mockImplementation(async (from, to) => {
      if (to === main) throw new Error("EBUSY");
      await rename(from, to);
    });
    await expect(p.save()).rejects.toThrow("EBUSY");
    await expect(p.save()).rejects.toThrow("recovery required");
    expect(adapter.files.has(backup)).toBe(true);
    busy.mockRestore();
    p.database.close();
    const reopened = await DatabasePersistence.open(adapter as never, dir);
    expect(reopened.database.getLastSuccessfulSync()).toBe(3);
    reopened.database.close();
  });

  it("can resume after a failed mobile rollback once the lock is released", async () => {
    const adapter = new MemoryAdapter();
    adapter.files.set(main, await snapshot(3));
    const p = await DatabasePersistence.open(adapter as never, dir);
    p.database.setLastSuccessfulSync(4);
    const rename = adapter.rename.bind(adapter);
    const busy = vi.spyOn(adapter, "rename").mockImplementation(async (from, to) => {
      if (to === main) throw new Error("EBUSY");
      await rename(from, to);
    });
    await expect(p.save()).rejects.toThrow("EBUSY");
    busy.mockRestore();
    await p.save();
    expect([...adapter.files.keys()]).toEqual([main]);
    const reopened = await DatabasePersistence.open(adapter as never, dir);
    expect(reopened.database.getLastSuccessfulSync()).toBe(4);
    reopened.database.close();
    p.database.close();
  });

  it("preserves all damaged candidates when no usable file remains", async () => {
    const adapter = new MemoryAdapter();
    for (const path of [main, backup, tmp]) adapter.files.set(path, new Uint8Array([1, 2, 3]));
    const before = new Map(adapter.files);
    await expect(DatabasePersistence.open(adapter as never, dir)).rejects.toMatchObject({ kind: "corrupt" });
    expect(adapter.files).toEqual(before);
  });

  it.each(["ENOSPC", "short"])("protects the mobile main file after a %s write", async failure => {
    Platform.isDesktopApp = false;
    const adapter = Object.assign(new MemoryAdapter(), { getBasePath: vi.fn() });
    const original = await snapshot(1);
    adapter.files.set(main, original);
    const p = await DatabasePersistence.open(adapter as never, dir);
    p.database.setLastSuccessfulSync(2);
    vi.spyOn(adapter, "writeBinary").mockImplementationOnce(async path => {
      adapter.files.set(path, new Uint8Array());
      if (failure === "ENOSPC") throw new Error("ENOSPC");
    });
    await expect(p.save()).rejects.toMatchObject({ kind: failure === "short" ? "save" : "space" });
    expect(adapter.files.get(main)).toEqual(original);
    expect(adapter.files.has(tmp)).toBe(false);
    expect(adapter.getBasePath).not.toHaveBeenCalled();
    p.database.close();
  });
});

describe("native desktop database writes", () => {
  async function fixture(failure?: "space" | "locked") {
    const root = await mkdtemp(join(tmpdir(), "yunpan-db-"));
    roots.push(root);
    const path = join(root, "sync.sqlite");
    const original = await snapshot(10);
    await writeFile(path, original);
    const adapter = { getBasePath: () => root };
    if (failure) {
      const native = (await fileIO.desktopFile(adapter as never, "sync.sqlite"))!;
      const fs = { ...native.fs };
      if (failure === "space") {
        fs.statfs = vi.fn(async () => ({ bavail: 1, bsize: 4096 })) as unknown as typeof fs.statfs;
        fs.open = vi.fn(() => { throw new Error("unexpected file creation"); });
      } else fs.rename = vi.fn(async () => { throw new Error("EPERM: file in use"); });
      vi.spyOn(fileIO, "desktopFile").mockResolvedValue({ ...native, fs });
    }
    const p = await DatabasePersistence.open(adapter as never, "");
    p.database.setLastSuccessfulSync(20);
    return { root, adapter, p, path, original };
  }

  it("replaces a real file repeatedly without adapter operations, backups or stale temp files", async () => {
    const { root, adapter, p } = await fixture();
    await p.save();
    await p.close();
    expect(await readdir(root)).toEqual(["sync.sqlite"]);
    const restored = await DatabasePersistence.open(adapter as never, "");
    expect(restored.database.getLastSuccessfulSync()).toBe(20);
    restored.database.close();
  });

  it("does not remove a new temporary file created by another writer", async () => {
    const { p, path, original } = await fixture();
    await writeFile(path + ".tmp", "other writer");
    await expect(p.save()).rejects.toMatchObject({ kind: "save" });
    expect(await readFile(path + ".tmp", "utf8")).toBe("other writer");
    expect(new Uint8Array(await readFile(path))).toEqual(original);
    p.database.close();
  });

  it("prevents a stale instance from overwriting a newer committed snapshot", async () => {
    const { p, adapter, root } = await fixture();
    const newer = await DatabasePersistence.open(adapter as never, "");
    newer.database.setLastSuccessfulSync(30);
    await newer.close();
    await expect(p.save()).rejects.toMatchObject({ kind: "changed" });
    p.database.close();
    const restored = await DatabasePersistence.open(adapter as never, "");
    expect(restored.database.getLastSuccessfulSync()).toBe(30);
    expect(await readdir(root)).toEqual(["sync.sqlite"]);
    restored.database.close();
  });

  it("checks external changes even when a clean checkpoint skips export", async () => {
    const { p, path } = await fixture();
    await p.save();
    await writeFile(path, "external change");
    await expect(p.save()).rejects.toMatchObject({ kind: "changed" });
    expect(await readFile(path, "utf8")).toBe("external change");
    await p.close(false);
  });

  it("blocks an older writer from replacing a newer journal and resumes after a failed flush", async () => {
    const { p, path, adapter, root } = await fixture();
    p.database.saveTransferSession("up", session);
    await p.save();
    const stale = await DatabasePersistence.open(adapter as never, "");
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    const old = await readFile(path + ".progress");
    stale.database.setLastSuccessfulSync(99);
    await expect(stale.save()).rejects.toMatchObject({ kind: "changed" });
    await stale.close(false);
    const handle = await open(path, "r");
    const proto = Object.getPrototypeOf(handle);
    await handle.close();
    p.database.completeTransferBlock("up", 2);
    vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(p.save("block")).rejects.toMatchObject({ kind: "space" });
    expect(await readFile(path + ".progress")).toEqual(old);
    expect((await readdir(root)).sort()).toEqual(["sync.sqlite", "sync.sqlite.progress"]);
    await p.close(false);
    const restored = await DatabasePersistence.open(adapter as never, "");
    expect(restored.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    expect(restored.database.getLastSuccessfulSync()).toBe(20);
    await restored.close();
    expect(await readdir(root)).toEqual(["sync.sqlite"]);
  });

  it("leaves the previous snapshot intact on flush failure", async () => {
    const { root, p, path, original } = await fixture();
    const handle = await open(path, "r");
    const proto = Object.getPrototypeOf(handle);
    await handle.close();
    vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(p.save()).rejects.toMatchObject({ kind: "space" });
    expect(new Uint8Array(await readFile(path))).toEqual(original);
    expect(await readdir(root)).toEqual(["sync.sqlite"]);
    p.database.close();
  });

  it.each(["space", "locked"] as const)("preserves the main file on %s failure", async failure => {
    const { root, p, path, original } = await fixture(failure);
    await expect(p.save()).rejects.toMatchObject({ kind: failure === "space" ? "space" : "save" });
    expect(new Uint8Array(await readFile(path))).toEqual(original);
    expect(await readdir(root)).toEqual(["sync.sqlite"]);
    p.database.close();
  });
});

describe("database file persistence", () => {
  it("serializes concurrent saves and leaves only the database snapshot", async () => {
    const adapter = new MemoryAdapter();
    const persistence = await DatabasePersistence.open(adapter as never, ".obsidian/plugins/yunpan-sync");
    persistence.database.setLastSuccessfulSync(100);

    await Promise.all([persistence.save(), persistence.save(), persistence.save()]);

    expect(adapter.peakWrites).toBe(1);
    expect(adapter.writes).toBe(1);
    expect(adapter.files.has(".obsidian/plugins/yunpan-sync/sync.sqlite")).toBe(true);
    expect(adapter.files.has(".obsidian/plugins/yunpan-sync/sync.sqlite.tmp")).toBe(false);
    expect(adapter.files.has(".obsidian/plugins/yunpan-sync/sync.sqlite.backup")).toBe(false);
  });

  it("covers mutations requested during a write with a subsequent durable snapshot", async () => {
    const adapter = new MemoryAdapter();
    const persistence = await DatabasePersistence.open(adapter as never, ".obsidian/plugins/yunpan-sync");
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    const write = adapter.writeBinary.bind(adapter);
    let firstWrite = true;
    adapter.writeBinary = async (path, data) => {
      if (firstWrite) { firstWrite = false; started(); await gate; }
      await write(path, data);
    };
    const first = persistence.save();
    await writing;
    persistence.database.setLastSuccessfulSync(200);
    const second = persistence.save();
    release();
    await second; await first;
    expect(adapter.writes).toBe(2);
    const restored = await DatabasePersistence.open(adapter as never, ".obsidian/plugins/yunpan-sync");
    expect(restored.database.getLastSuccessfulSync()).toBe(200);
    expect(adapter.peakWrites).toBe(1);
  });

  it("restores the previous database when atomic replacement fails", async () => {
    const adapter = new MemoryAdapter();
    const persistence = await DatabasePersistence.open(adapter as never, ".obsidian/plugins/yunpan-sync");
    persistence.database.setLastSuccessfulSync(100);
    await persistence.save();
    const original = adapter.files.get(".obsidian/plugins/yunpan-sync/sync.sqlite")!.slice();
    persistence.database.setLastSuccessfulSync(200);
    adapter.failReplacement = true;

    await expect(persistence.save()).rejects.toThrow("replacement failed");

    expect(adapter.files.get(".obsidian/plugins/yunpan-sync/sync.sqlite")).toEqual(original);
    expect(adapter.files.has(".obsidian/plugins/yunpan-sync/sync.sqlite.tmp")).toBe(false);
    expect(adapter.files.has(".obsidian/plugins/yunpan-sync/sync.sqlite.backup")).toBe(false);
  });
});

describe("durable block checkpoints", () => {
  const openDB = (adapter: MemoryAdapter) => DatabasePersistence.open(adapter as never, dir);

  async function fixture() {
    const adapter = new MemoryAdapter();
    const p = await openDB(adapter);
    p.database.saveTransferSession("up", session);
    p.database.setDownloadState({ taskId: "down", binding: "private-account", identity: "private-file" });
    await p.save();
    return { adapter, p };
  }

  it("skips clean saves across reloads but persists prepared statements and exports that reset SQLite counters", async () => {
    const { p, adapter } = await fixture();
    await p.save();
    p.database.recoverInterruptedTasks();
    await p.close();
    const next = await openDB(adapter);
    await next.save();
    expect(adapter.writes).toBe(1);
    next.database.taskBatch(() => next.database.enqueue({ id: "1", path: "a", kind: "upload", payload: {} }));
    await next.save();
    next.database.setLastSuccessfulSync(42);
    next.database.export();
    await next.close();
    expect(adapter.writes).toBe(3);
    const reopened = await openDB(adapter);
    expect(reopened.database.taskCounts().queued).toBe(1);
    expect(reopened.database.getLastSuccessfulSync()).toBe(42);
    await reopened.close(false);
  });

  it("persists a schema-only migration on the first clean close", async () => {
    const { p, adapter } = await fixture();
    await p.close();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(adapter.files.get(main));
    raw.run("PRAGMA user_version=1");
    adapter.files.set(main, raw.export().slice());
    raw.close();
    await (await openDB(adapter)).close();
    const saved = new SQL.Database(adapter.files.get(main));
    expect(saved.exec("PRAGMA user_version")[0]?.values[0]?.[0]).toBe(2);
    saved.close();
  });

  it("coalesces simultaneous blocks, skips duplicate requests and restores both directions before compaction", async () => {
    const { adapter, p } = await fixture();
    const before = adapter.files.get(main);
    p.database.completeTransferBlock("up", 1);
    const one = p.save("block");
    p.database.saveDownloadBlock("down", 0, "a".repeat(64), 31);
    await Promise.all([one, p.save("block")]);
    await p.save("block");
    expect(adapter.writes).toBe(2);
    expect(adapter.files.get(main)).toBe(before);
    const small = adapter.files.get(progress)!;
    expect(small.byteLength).toBeLessThan(1024);
    expect(new TextDecoder().decode(small)).not.toMatch(/private-|yunpan\.360/);
    await p.close(false);
    const next = await openDB(adapter);
    expect(next.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    expect(next.database.downloadBlock("down", 0)).toEqual({ hash: "a".repeat(64), size: 31 });
    await next.close();
    expect([...adapter.files.keys()]).toEqual([main]);
    const final = await openDB(adapter);
    expect(final.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    expect(final.database.downloadBlock("down", 0)?.size).toBe(31);
    await final.close(false);
  });

  it("compacts on the eighth block and forces mixed and urgent saves into the main file", async () => {
    const { adapter, p } = await fixture();
    const before = adapter.files.get(main);
    for (let i = 1; i <= 8; i++) {
      p.database.completeTransferBlock("up", i);
      await p.save("block");
      expect(adapter.files.has(progress)).toBe(i < 8);
      if (i < 8) expect(adapter.files.get(main)).toBe(before);
    }
    expect(adapter.files.get(main)).not.toBe(before);
    p.database.completeTransferBlock("up", 9);
    p.database.setLastSuccessfulSync(50);
    await p.save("block");
    expect(adapter.files.has(progress)).toBe(false);
    p.database.completeTransferBlock("up", 10);
    await Promise.all([p.save("block"), p.save()]);
    expect(adapter.files.has(progress)).toBe(false);
    expect(adapter.writes).toBe(11);
    await p.close(false);
    const result = await openDB(adapter);
    expect(result.database.completedTransferBlocks("up").size).toBe(10);
    expect(result.database.getLastSuccessfulSync()).toBe(50);
    await result.close(false);
  });

  it("waits for a critical save requested during a journal write and includes its new state", async () => {
    const { adapter, p } = await fixture();
    const write = adapter.writeBinary.bind(adapter);
    let critical!: Promise<void>;
    vi.spyOn(adapter, "writeBinary").mockImplementationOnce(async (path, data) => {
      expect(path).toBe(progress + ".tmp");
      p.database.saveTransferSession("up", { ...session, finalTicket: "final" });
      critical = p.save();
      await write(path, data);
    });
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    await critical;
    expect(adapter.peakWrites).toBe(1);
    expect(adapter.files.has(progress)).toBe(false);
    await p.close(false);
    const result = await openDB(adapter);
    expect(result.database.getTransferSession("up")?.finalTicket).toBe("final");
    expect(result.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    await result.close(false);
  });

  it("never replays rolled back blocks, even when the number of SQL changes matches", async () => {
    const { adapter, p } = await fixture();
    expect(() => p.database.transaction(() => {
      p.database.completeTransferBlock("up", 1);
      throw new Error("rollback");
    })).toThrow("rollback");
    await p.save("block");
    await p.close(false);
    const next = await openDB(adapter);
    expect(next.database.completedTransferBlocks("up").size).toBe(0);
    await next.close(false);
  });

  it.each(["truncated", "altered", "oversize", "different session"])("ignores a %s journal without losing the main snapshot", async failure => {
    const { p, adapter } = await fixture();
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    const old = adapter.files.get(progress)!;
    if (failure === "different session") {
      p.database.clearTransfer("up");
      p.database.saveTransferSession("up", { ...session, tid: "new" });
      await p.save();
      adapter.files.set(progress, old);
    } else if (failure === "truncated") adapter.files.set(progress, old.slice(0, 10));
    else if (failure === "oversize") adapter.files.set(progress, new Uint8Array(17 * 1024));
    else adapter.files.set(progress, new TextEncoder().encode(new TextDecoder().decode(old).replace('"index":1', '"index":2')));
    await p.close(false);
    const next = await openDB(adapter);
    expect(next.database.completedTransferBlocks("up").size).toBe(0);
    expect(next.database.getTransferSession("up")?.tid).toBe(failure === "different session" ? "new" : "session");
    await next.close(false);
  });

  it("does not create a new empty baseline from orphaned progress", async () => {
    const { p, adapter } = await fixture();
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    await p.close(false);
    adapter.files.delete(main);
    await expect(openDB(adapter)).rejects.toMatchObject({ kind: "corrupt" });
    expect([...adapter.files.keys()]).toEqual([progress]);
  });

  it("restores the last committed mobile progress backup after an interrupted replacement", async () => {
    const { p, adapter } = await fixture();
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    await p.close(false);
    await adapter.rename(progress, progress + ".backup");
    adapter.files.set(progress + ".tmp", new Uint8Array(0));
    const next = await openDB(adapter);
    expect(next.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    await next.close();
    expect(adapter.files.has(progress + ".backup")).toBe(false);
  });

  it("retains the journal on failed compaction and retries a full save after export", async () => {
    const { p, adapter } = await fixture();
    p.database.completeTransferBlock("up", 1);
    await p.save("block");
    adapter.failReplacement = true;
    await expect(p.save()).rejects.toThrow("replacement failed");
    const restarted = await openDB(adapter);
    expect(restarted.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    await restarted.close(false);
    await p.save();
    expect([...adapter.files.keys()]).toEqual([main]);
    await p.close();
    const final = await openDB(adapter);
    expect(final.database.completedTransferBlocks("up")).toEqual(new Set([1]));
    await final.close(false);
  });
});

describe("transfer restart with real checkpoints", () => {
  it("resumes at the missing block and binds a persisted final ticket exactly once after restart", async () => {
    const adapter = new MemoryAdapter();
    const reopen = () => DatabasePersistence.open(adapter as never, dir);
    const input = { transferId: "upload", path: "/file.bin", data: new Uint8Array(512 * 1024 + 1), ctime: 0, mtime: 0 };
    const api = { call: vi.fn().mockResolvedValueOnce({ https: session.endpoint, tk: "pre" })
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ nid: "1" }) };
    let interrupted = false;
    const blocks: number[] = [];
    const store = {
      callJson: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "Upload.request") return { tid: "t1" };
        if (method === "Upload.commit") return { tk: "final" };
        if (params.bidx === 2 && !interrupted) { interrupted = true; throw new Error("offline"); }
        blocks.push(Number(params.bidx));
        return {};
      }),
      download: vi.fn(),
    };
    const run = (p: DatabasePersistence) =>
      new UploadMachine(api, () => store, p.database, undefined, mode => p.save(mode)).upload(input);
    const first = await reopen();
    await expect(run(first)).rejects.toThrow("offline");
    expect(adapter.files.has(progress)).toBe(true);
    await first.close(false);

    const second = await reopen();
    expect(second.database.completedTransferBlocks("upload")).toEqual(new Set([1]));
    await expect(run(second)).rejects.toThrow("offline");
    expect(blocks).toEqual([1, 2]);
    expect(adapter.files.has(progress)).toBe(false);
    await second.close(false);

    const third = await reopen();
    expect(third.database.getTransferSession("upload")?.finalTicket).toBe("final");
    await expect(run(third)).resolves.toMatchObject({ nid: "1" });
    expect(store.callJson.mock.calls.map(call => call[0])).toEqual([
      "Upload.request", "Upload.block", "Upload.block", "Upload.block", "Upload.commit",
    ]);
    expect(api.call).toHaveBeenLastCalledWith("Sync.addFile", expect.objectContaining({ tk: "final" }));
    await third.close(false);
    const fourth = await reopen();
    expect(fourth.database.getTransferSession("upload")).toBeUndefined();
    await fourth.close();
  });

  it("never sends Upload.commit or binds after a failed block checkpoint", async () => {
    const adapter = new MemoryAdapter();
    const p = await DatabasePersistence.open(adapter as never, dir);
    const api = { call: vi.fn().mockResolvedValue({ https: session.endpoint, tk: "pre" }) };
    const store = { callJson: vi.fn().mockResolvedValue({ tid: "t1" }), download: vi.fn() };
    const write = adapter.writeBinary.bind(adapter);
    vi.spyOn(adapter, "writeBinary").mockImplementation(async (path, bytes) => {
      if (path === progress + ".tmp") throw new Error("ENOSPC");
      await write(path, bytes);
    });
    await expect(new UploadMachine(api, () => store, p.database, undefined, mode => p.save(mode)).upload({
      transferId: "up", path: "/file.bin", data: new Uint8Array(512 * 1024 + 1), ctime: 0, mtime: 0,
    })).rejects.toMatchObject({ kind: "space" });
    expect(store.callJson.mock.calls.map(call => call[0])).toEqual(["Upload.request", "Upload.block"]);
    expect(api.call).toHaveBeenCalledTimes(1);
    await p.close(false);
    const restarted = await DatabasePersistence.open(adapter as never, dir);
    expect(restarted.database.getTransferSession("up")?.tid).toBe("t1");
    expect(restarted.database.completedTransferBlocks("up").size).toBe(0);
    await restarted.close();
  });

  it("checks actual cached bytes after replay and invalidates a damaged block durably", async () => {
    const adapter = new MemoryAdapter();
    const stat = adapter.stat.bind(adapter);
    const folders = new Set<string>();
    const cacheAdapter = Object.assign(adapter, {
      stat: async (path: string) => folders.has(path) ? { type: "folder" } : stat(path),
      mkdir: async (path: string) => { folders.add(path); },
    });
    const cache = (p: DatabasePersistence) => new DownloadCache(cacheAdapter as never,
      p.database, "binding", "down", mode => p.save(mode));
    const first = await DatabasePersistence.open(adapter as never, dir);
    const writer = cache(first);
    await writer.prepare("file");
    await writer.write(0, new Uint8Array([1, 2]));
    await writer.write(1, new Uint8Array([3, 4]));
    expect(adapter.files.has(progress)).toBe(true);
    await first.close(false);
    const damaged = [...adapter.files.keys()].find(path => path.endsWith("/1.part"))!;
    adapter.files.set(damaged, new Uint8Array([0, 0]));
    const next = await DatabasePersistence.open(adapter as never, dir);
    const reader = cache(next);
    expect(next.database.downloadBlock("down", 1)?.size).toBe(2);
    await reader.prepare("file");
    expect(await reader.read(0)).toEqual(new Uint8Array([1, 2]));
    expect(await reader.read(1)).toBeUndefined();
    await next.close(false);
    const final = await DatabasePersistence.open(adapter as never, dir);
    expect(final.database.downloadBlock("down", 1)).toBeUndefined();
    expect(final.database.downloadBlock("down", 0)?.size).toBe(2);
    await final.close();
  });
});

describe("mobile scan summary journal", () => {
  const summary = { at: 200, diagnostics: { startedAt: 190, durationMs: 10, localBytes: 0, stages: { compare: 2 } } };
  it.each(["truncated", "altered", "different snapshot", "mixed"])("keeps the main snapshot safe for a %s summary", async condition => {
    const adapter = new MemoryAdapter();
    const p = await DatabasePersistence.open(adapter as never, dir);
    p.database.setLastSuccessfulSync(100);
    await p.save();
    p.database.recordScanSummary(summary);
    await p.save();
    const journal = adapter.files.get(progress)!.slice();
    expect(journal.length).toBeLessThan(1024);
    if (condition === "truncated") adapter.files.set(progress, journal.slice(0, 45));
    if (condition === "altered") {
      const decoded = JSON.parse(new TextDecoder().decode(journal));
      decoded.summary.at = 123456;
      adapter.files.set(progress, new TextEncoder().encode(JSON.stringify(decoded)));
    }
    if (condition === "different snapshot" || condition === "mixed") {
      p.database.recordScanSummary({ ...summary, at: 300 });
      p.database.putBase("file", { kind: "file", size: 4, mtime: 5, hash: "abcd" });
      await p.save();
      expect(adapter.files.has(progress)).toBe(false);
      if (condition === "different snapshot") adapter.files.set(progress, journal);
    }
    await p.close(false);
    const restored = await DatabasePersistence.open(adapter as never, dir);
    const newer = ["different snapshot", "mixed"].includes(condition);
    expect(restored.database.getLastSuccessfulSync()).toBe(newer ? 300 : 100);
    expect(Boolean(restored.database.getBase("file"))).toBe(newer);
    await restored.close();
  });

  it("recovers the previous completed scan if a summary replacement is interrupted", async () => {
    const adapter = new MemoryAdapter();
    const p = await DatabasePersistence.open(adapter as never, dir);
    p.database.setLastSuccessfulSync(100);
    await p.save();
    p.database.recordScanSummary(summary);
    await p.save();
    await p.close(false);
    await adapter.rename(progress, progress + ".backup");
    adapter.files.set(progress + ".tmp", new Uint8Array(5));
    const restored = await DatabasePersistence.open(adapter as never, dir);
    expect(restored.database.getLastSuccessfulSync()).toBe(200);
    await restored.close();
  });
});
