import initSqlJs from "sql.js";
import { readFileSync } from "node:fs";
import { DatabasePersistence } from "../src/storage/persistence.js";

vi.mock("sql.js/dist/sql-wasm.wasm", () => ({
  default: new Uint8Array(readFileSync("node_modules/sql.js/dist/sql-wasm.wasm")),
}));
import { afterAll, describe, expect, it, vi } from "vitest";
import { Platform, TAbstractFile, TFile, TFolder } from "obsidian";
import { SyncEngine } from "../src/sync/engine.js";
import { CloudIdentityUnavailableError } from "../src/net/openapi-client.js";
import { SyncDatabase } from "../src/storage/database.js";
import { DEFAULT_SETTINGS, FILE_SIZE_MB, normalizeSettings, WORKSPACE_FILTER_RULES, type PluginSettings } from "../src/settings.js";
import { cloudFileHashes } from "../src/transfer/hashes.js";
import type { SyncQuota } from "../src/sync/quota.js";
import { DownloadMachine } from "../src/transfer/download.js";
import { OpenApiError } from "../src/net/openapi-client.js";
import { interruptSyncForDisconnect, resumeSyncAfterReconnect } from "../src/sync/connectivity.js";

// This in-memory adapter models Android/ext4 path segments, whose limit is 255 UTF-8 bytes.
Platform.isAndroidApp = true;
Platform.isMobileApp = true;
Platform.isDesktopApp = false;
afterAll(() => {
  Platform.isAndroidApp = false;
  Platform.isMobileApp = false;
  Platform.isDesktopApp = true;
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TestFile = TFile as unknown as new (path: string, stat: { ctime: number; mtime: number; size: number }) => TFile;
const TestFolder = TFolder as unknown as new (path: string) => TFolder;

type LocalEntry = { kind: "file"; data: Uint8Array; ctime: number; mtime: number } | { kind: "directory" };

/** Like ext4/f2fs on Android: a single path segment is limited to 255 UTF-8 bytes. */
function assertNameLength(path: string): void {
  if (path.split("/").some(segment => new TextEncoder().encode(segment).length > 255)) throw new Error("FILE_NOTCREATED");
}
function pathKeyForTest(path: string): string { return path.normalize("NFC").toLocaleLowerCase("en-US"); }

class MemoryVault {
  readonly entries = new Map<string, LocalEntry>();
  private clock = 1_700_000_000_000;
  failAtomicReplacement = false;
  loadedFilesOverride?: TAbstractFile[];
  caseInsensitive = false;
  useCachedLookups = false;

  private diskPath(path: string): string {
    return this.caseInsensitive
      ? [...this.entries.keys()].find(candidate => candidate.normalize("NFC").toLowerCase() === path.normalize("NFC").toLowerCase()) ?? path
      : path;
  }
  afterRename?: (source: string, destination: string) => void;
  onRename?: (source: string, destination: string) => void;
  childRenameEventsFirst = false;

  readonly adapter: {
    exists(path: string, sensitive?: boolean): Promise<boolean>;
    stat(path: string): Promise<{ type: "file" | "folder"; size: number; ctime: number; mtime: number } | null>;
    readBinary(path: string): Promise<ArrayBuffer>;
    writeBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<void>;
    rename(source: string, destination: string): Promise<void>;
    remove(path: string): Promise<void>;
    rmdir(path: string, recursive: boolean): Promise<void>;
    trashLocal(path: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
  };

  constructor() {
    this.adapter = {
      exists: async (path) => this.entries.has(this.diskPath(path)),
      stat: async (path) => {
      const entry = this.entries.get(this.diskPath(path));
      if (!entry) return null;
      return entry.kind === "directory"
        ? { type: "folder", size: 0, ctime: 0, mtime: 0 }
        : { type: "file", size: entry.data.byteLength, ctime: entry.ctime, mtime: entry.mtime };
      },
      readBinary: async (path) => this.entries.get(this.diskPath(path))?.kind === "file"
        ? (this.entries.get(this.diskPath(path)) as Extract<LocalEntry, { kind: "file" }>).data.slice().buffer
        : Promise.reject(new Error(`missing file ${path}`)),
      writeBinary: async (path, data, options) => {
        assertNameLength(path);
        const now = ++this.clock;
        this.entries.set(this.diskPath(path), { kind: "file", data: new Uint8Array(data), ctime: now, mtime: options?.mtime ?? now });
      },
      rename: async (source, destination) => {
        if (this.failAtomicReplacement && source.includes(".yunpan-sync-") && source.endsWith(".part")) {
          this.failAtomicReplacement = false;
          throw new Error("atomic replacement failed");
        }
        assertNameLength(destination);
        this.renamePath(source, destination);
      },
      remove: async (path) => { this.removePath(path); },
      rmdir: async (path, recursive) => {
        if (!recursive && [...this.entries.keys()].some(entry => entry.startsWith(`${path}/`))) throw new Error("Directory not empty");
        this.removePath(path);
      },
      trashLocal: async (path) => { this.removePath(path); },
      mkdir: async (path) => { this.entries.set(path, { kind: "directory" }); },
      list: async (path) => {
        path = this.diskPath(path);
        const prefix = path ? `${path}/` : "";
        const files: string[] = [];
        const folders: string[] = [];
        for (const [candidate, entry] of this.entries) {
          if (!candidate.startsWith(prefix) || candidate.slice(prefix.length).includes("/")) continue;
          (entry.kind === "file" ? files : folders).push(candidate);
        }
        return { files, folders };
      },
    };
  }

  putFile(path: string, text: string): void {
    const now = ++this.clock;
    this.entries.set(path, { kind: "file", data: encoder.encode(text), ctime: now, mtime: now });
  }
  mkdir(path: string): void { this.entries.set(path, { kind: "directory" }); }
  delete(pathOrFile: string | TAbstractFile): void {
    const path = typeof pathOrFile === "string" ? pathOrFile : pathOrFile.path;
    this.removePath(path);
    if (typeof pathOrFile !== "string" && this.loadedFilesOverride) {
      const root = pathOrFile.path;
      this.loadedFilesOverride = this.loadedFilesOverride.filter(entry =>
        entry !== pathOrFile && entry.path !== root && !entry.path.startsWith(`${root}/`));
    }
  }
  text(path: string): string | undefined {
    const entry = this.entries.get(path);
    return entry?.kind === "file" ? decoder.decode(entry.data) : undefined;
  }
  paths(): string[] { return [...this.entries.keys()].sort(); }
  getAllLoadedFiles(): TAbstractFile[] {
    if (this.loadedFilesOverride) return this.loadedFilesOverride;
    return [...this.entries].map(([path, entry]) => entry.kind === "directory"
      ? new TestFolder(path)
      : new TestFile(path, { ctime: entry.ctime, mtime: entry.mtime, size: entry.data.byteLength }));
  }
  getFileByPath(path: string): TFile | null {
    if (this.useCachedLookups && this.loadedFilesOverride) {
      return this.loadedFilesOverride.find(entry => entry.path === path && entry instanceof TFile) as TFile ?? null;
    }
    const entry = this.entries.get(path);
    return entry?.kind === "file" ? new TestFile(path, { ctime: entry.ctime, mtime: entry.mtime, size: entry.data.byteLength }) : null;
  }
  getAbstractFileByPath(path: string): TAbstractFile | null {
    if (this.useCachedLookups && this.loadedFilesOverride) return this.loadedFilesOverride.find(entry => entry.path === path) ?? null;
    const entry = this.entries.get(path);
    if (!entry) return null;
    return entry.kind === "file" ? this.getFileByPath(path) : new TestFolder(path);
  }
  async readBinary(file: TFile): Promise<ArrayBuffer> { return this.adapter.readBinary(file.path); }
  async createFolder(path: string): Promise<void> { this.mkdir(path); }
  async rename(file: TAbstractFile, destination: string): Promise<void> {
    if (this.useCachedLookups && this.loadedFilesOverride?.some(entry => entry.path === destination && entry !== file)) {
      throw new Error(`Obsidian cache destination already exists: ${destination}`);
    }
    const source = file.path;
    this.renamePath(source, destination);
    file.path = destination;
  }
  async trash(file: TAbstractFile, _system = false): Promise<void> {
    if (!this.entries.has(this.diskPath(file.path))) throw new Error(`missing trash source ${file.path}`);
    this.removePath(file.path);
    if (this.loadedFilesOverride) {
      const root = file.path;
      this.loadedFilesOverride = this.loadedFilesOverride.filter(entry =>
        entry !== file && entry.path !== root && !entry.path.startsWith(`${root}/`));
    }
  }

  private renamePath(source: string, destination: string): void {
    source = this.diskPath(source);
    if (this.caseInsensitive && source !== destination && this.diskPath(destination) === source) return;
    const parent = destination.slice(0, destination.lastIndexOf("/"));
    if (destination.includes("/") && this.entries.get(parent)?.kind !== "directory") throw new Error(`ENOENT: rename ${source} -> ${destination}`);
    const matches = [...this.entries].filter(([path]) => path === source || path.startsWith(`${source}/`));
    if (matches.length === 0) throw new Error(`missing ${source}`);
    for (const [path] of matches) this.entries.delete(path);
    for (const [path, entry] of matches) this.entries.set(`${destination}${path.slice(source.length)}`, entry);
    const events = this.childRenameEventsFirst ? [...matches].reverse() : matches;
    for (const [path] of events) this.onRename?.(path, `${destination}${path.slice(source.length)}`);
    this.afterRename?.(source, destination);
  }
  private removePath(path: string): void {
    path = this.diskPath(path);
    for (const candidate of [...this.entries.keys()]) {
      if (candidate === path || candidate.startsWith(`${path}/`)) this.entries.delete(candidate);
    }
  }
}

type CloudEntry = { nid: string; pid: string; path: string; isDir: boolean; data?: Uint8Array; hash?: string; version: number; mtime: number; status?: number };

class MemoryCloud {
  omitFileSizes = false;
  quota: SyncQuota = { isVip: true, availableBytes: 1_000_000 };
  readonly entries = new Map<string, CloudEntry>();
  private changes: CloudEntry[] = [];
  private nextNid = 2;
  version = 1;
  uploadDelayMs = 0;
  failUploadPath?: string;
  activeUploads = 0;
  peakUploads = 0;
  omitUploadNid = false;
  beforeRename?: () => void;
  renameError?: string;
  readonly calls: string[] = [];
  readonly listPaths: string[] = [];

  constructor() {
    this.entries.set("/Obsidian", { nid: "1", pid: "0", path: "/Obsidian", isDir: true, version: 1, mtime: 0 });
  }

  async putFile(path: string, text: string): Promise<string> {
    const normalized = path.replace(/\/$/, "");
    const current = this.entries.get(normalized);
    const data = encoder.encode(text);
    const hash = (await cloudFileHashes(data)).fileHash;
    const entry: CloudEntry = { nid: current?.nid ?? String(this.nextNid++), pid: this.parentNid(normalized), path: normalized,
      isDir: false, data, hash, version: ++this.version, mtime: this.version };
    this.entries.set(normalized, entry);
    this.changes.push(entry);
    return entry.nid;
  }
  mkdir(path: string): string {
    const normalized = path.replace(/\/$/, "");
    const current = this.entries.get(normalized);
    if (current) return current.nid;
    const entry: CloudEntry = { nid: String(this.nextNid++), pid: this.parentNid(normalized), path: normalized,
      isDir: true, version: ++this.version, mtime: 0 };
    this.entries.set(normalized, entry);
    this.changes.push(entry);
    return entry.nid;
  }
  remove(path: string): void {
    const normalized = path.replace(/\/$/, "");
    const removed = [...this.entries.values()].filter((entry) => entry.path === normalized || entry.path.startsWith(`${normalized}/`));
    for (const entry of removed) this.entries.delete(entry.path);
    const root = removed.find((entry) => entry.path === normalized);
    if (root) this.changes.push({ ...root, version: ++this.version, status: 10 });
  }
  rename(source: string, destination: string): void {
    const matches = [...this.entries.values()].filter((entry) => entry.path === source || entry.path.startsWith(`${source}/`));
    if (matches.length === 0) throw new Error("源文件不存在");
    if (source !== destination && this.entries.has(destination)) throw new Error("目标已存在");
    for (const entry of matches) this.entries.delete(entry.path);
    for (const entry of matches) {
      const moved = { ...entry, path: `${destination}${entry.path.slice(source.length)}`, version: ++this.version };
      moved.pid = this.parentNid(moved.path);
      this.entries.set(moved.path, moved);
      this.changes.push(moved);
    }
  }
  /** Mirrors the real OpenAPI: a directory without its trailing slash (or a file with one) is "not found". */
  requireNodePath(raw: string): string {
    const path = raw.replace(/\/$/, "");
    const entry = this.entries.get(path);
    if (entry && entry.isDir !== raw.endsWith("/")) throw new OpenApiError("源文件不存在", 3008);
    return path;
  }
  text(path: string): string | undefined { const data = this.entries.get(path)?.data; return data ? decoder.decode(data) : undefined; }
  paths(): string[] { return [...this.entries.keys()].filter((path) => path !== "/Obsidian").map((path) => path.slice("/Obsidian/".length)).sort(); }

  readonly api = { call: async <T>(method: string, input: Record<string, unknown>): Promise<T> => {
    this.calls.push(method);
    if (method === "User.getUserDetail") return { is_vip: 1, available_size: this.quota.availableBytes } as T;
    if (method === "Enterprise.getListByUser") return {} as T;
    if (method === "User.getVersion") return { ver: this.version } as T;
    if (method === "File.getList") {
      const path = String(input.path).replace(/\/$/, "");
      this.listPaths.push(String(input.path));
      if (!this.entries.get(path)?.isDir) throw new OpenApiError("源文件不存在", 3008);
      const children = [...this.entries.values()].filter(entry => entry.path.slice(0, entry.path.lastIndexOf("/")) === path)
        .sort((a, b) => a.path.localeCompare(b.path));
      const offset = (Number(input.page) - 1) * Number(input.page_size);
      return { node_list: await this.raw(children.slice(offset, offset + Number(input.page_size))),
        total: children.length, has_next_page: offset + Number(input.page_size) < children.length } as T;
    }
    if (method === "Incr.getBgsp") return { bgsp: "1", gsp: "1", ver: this.version, total: this.entries.size } as T;
    if (method === "Incr.getGlobalNodes") return { node_list: await this.raw([...this.entries.values()]), retnum: this.entries.size, gsp: "1", spnid: "0" } as T;
    if (method === "Incr.getIncrGlobal") {
      const changes = this.changes.splice(0);
      return { node_list: await this.raw(changes), retnum: changes.length, gsp: String(this.version), ver: this.version, spnid: "0" } as T;
    }
    if (method === "File.mkdir") return { nid: this.mkdir(String(input.fname)) } as T;
    if (method === "File.syncRecycle") { this.remove(String(input.fname)); return {} as T; }
    if (method === "File.rename") {
      this.beforeRename?.();
      if (this.renameError) throw new Error(this.renameError);
      // Real OpenAPI: directories must be addressed with a trailing slash on both src_name and new_name.
      const source = this.requireNodePath(String(input.src_name));
      const newName = String(input.new_name);
      if (this.entries.get(source)?.isDir && !newName.endsWith("/")) throw new OpenApiError("dest node invalid", 3009);
      const slash = source.lastIndexOf("/");
      this.rename(source, `${source.slice(0, slash + 1)}${newName.replace(/\/$/, "")}`);
      return {} as T;
    }
    if (method === "File.move") {
      const source = this.requireNodePath(String(input.src_name));
      this.rename(source, `${String(input.new_name).replace(/\/$/, "")}/${source.slice(source.lastIndexOf("/") + 1)}`);
      return {} as T;
    }
    throw new Error(`unexpected method ${method}`);
  } };

  readonly uploader = { upload: async (input: { path: string; data: Uint8Array; beforeCommit?: () => Promise<void> }): Promise<Record<string, unknown>> => {
    this.activeUploads++;
    this.peakUploads = Math.max(this.peakUploads, this.activeUploads);
    try {
      if (this.uploadDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.uploadDelayMs));
      if (input.path === this.failUploadPath) throw new Error("simulated upload failure");
      await input.beforeCommit?.();
      const nid = await this.putFile(input.path, decoder.decode(input.data));
      return this.omitUploadNid ? {} : { nid };
    } finally {
      this.activeUploads--;
    }
  } };
  readonly downloader = { download: async (input: { path: string; nid?: string }): Promise<Uint8Array> => {
    const entry = input.nid ? [...this.entries.values()].find((candidate) => candidate.nid === input.nid) : this.entries.get(input.path);
    if (!entry?.data) throw new Error(`missing remote file ${input.path}`);
    return entry.data.slice();
  } };

  private parentNid(path: string): string {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/Obsidian";
    return this.entries.get(parent)?.nid ?? "1";
  }
  private async raw(entries: CloudEntry[]): Promise<Record<string, unknown>[]> {
    return entries.map((entry) => ({ nid: entry.nid, pid: entry.pid, name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
      is_dir: entry.isDir ? 1 : 0, fhash: entry.hash, fsize: this.omitFileSizes && !entry.isDir ? undefined : entry.data?.byteLength ?? 0,
      fmtime: entry.mtime, nv: entry.version, status: entry.status }));
  }
}

async function harness(paused = false, checkpoint?: () => Promise<void>): Promise<{ vault: MemoryVault; cloud: MemoryCloud; engine: SyncEngine; db: SyncDatabase; settings: PluginSettings; statuses: import("../src/sync/engine.js").EngineStatus[] }> {
  const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
  const vault = new MemoryVault();
  const cloud = new MemoryCloud();
  const db = new SyncDatabase(new SQL.Database());
  const statuses: import("../src/sync/engine.js").EngineStatus[] = [];
  const settings = { ...DEFAULT_SETTINGS, paused, remoteRoot: "/Obsidian/", ownerQid: "42" };
  const engine = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never, cloud.downloader as never,
    () => settings, "42:vault", (status) => statuses.push(status), checkpoint, undefined, async () => cloud.quota,
    { maxAttempts: 1, retryDelay: () => 0 });
  return { vault, cloud, engine, db, settings, statuses };
}

async function synchronize(engine: SyncEngine): Promise<void> {
  await engine.synchronize(false, async (tasks) => new Set(tasks.map((task) => task.id)),
    async files => new Map(files.map(file => [file.path, "skip" as const])));
}

describe("complete in-memory two-way synchronization", () => {
  it("keeps only mergeable text bases without re-reading mobile downloads or backfilling attachments", async () => {
    const { vault, cloud, db, engine } = await harness();
    await cloud.putFile("/Obsidian/photo.PNG", "image");
    await cloud.putFile("/Obsidian/note.md", "a\nb\nc\n");
    vault.putFile("report.pdf", "scan");
    vault.putFile("binary.md", "one\0two");
    const read = vi.spyOn(vault.adapter, "readBinary");
    await synchronize(engine);
    expect(read.mock.calls.filter(([path]) => ["photo.PNG", "note.md"].includes(path))).toHaveLength(0);
    expect(db.getBaseContent("note.md")).toEqual(encoder.encode("a\nb\nc\n"));
    for (const path of ["photo.PNG", "report.pdf", "binary.md"]) {
      expect(db.getBase(path)?.hash).toBeTruthy();
      expect(db.getBaseContent(path)).toBeUndefined();
    }
    read.mockClear();
    await synchronize(engine);
    for (const path of ["photo.PNG", "report.pdf"]) {
      // The uploaded file already has a verified mobile scan. The download needs its first disk scan.
      expect(read.mock.calls.filter(([name]) => name === path)).toHaveLength(path === "photo.PNG" ? 1 : 0);
      expect(db.getBaseContent(path)).toBeUndefined();
    }
    vault.putFile("note.md", "left\nb\nc\n");
    await cloud.putFile("/Obsidian/note.md", "a\nb\nright\n");
    await synchronize(engine);
    expect(vault.text("note.md")).toBe("left\nb\nright\n");
    expect(cloud.text("/Obsidian/note.md")).toBe("left\nb\nright\n");
  });

  it("preserves a binary conflict and downloads the remote attachment just once", async () => {
    const { vault, cloud, db, engine } = await harness();
    vault.putFile("photo.png", "original");
    await synchronize(engine);
    vault.putFile("photo.png", "local");
    await cloud.putFile("/Obsidian/photo.png", "remote");
    const download = vi.spyOn(cloud.downloader, "download");
    await synchronize(engine);
    expect(download).toHaveBeenCalledTimes(1);
    expect(vault.text("photo.png")).toBe("remote");
    expect(vault.text(db.listUnresolvedConflicts()[0]!.conflictPath)).toBe("local");
  });

  it("preserves a confirmed binding's baselines when a restored snapshot lacks its cursor", async () => {
    const { engine, vault, db, cloud } = await harness();
    vault.putFile("keep.md", "original");
    await synchronize(engine);
    db.clearRemoteIndex("42:vault");
    const reset = vi.spyOn(db, "resetSyncState");
    engine.requireReconciliation();
    vault.putFile("keep.md", "edited locally");
    await synchronize(engine);
    expect(reset).not.toHaveBeenCalled();
    expect(cloud.text("/Obsidian/keep.md")).toBe("edited locally");
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it("retains the rescan marker on a local scan failure and consumes it after a clean restart", async () => {
    const { engine, vault, db, cloud, settings } = await harness();
    vault.putFile("keep.md", "original");
    await synchronize(engine);
    db.requireReconciliation();
    vi.spyOn(vault.adapter, "list").mockRejectedValueOnce(new Error("test scan interrupted"));
    await expect(synchronize(engine)).rejects.toThrow("test scan interrupted");
    expect(db.needsReconciliation()).toBe(true);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const restored = new SyncDatabase(new SQL.Database(db.export()));
    const restarted = new SyncEngine(vault as never, restored, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => {}, undefined, undefined, async () => cloud.quota);
    const publish = vi.spyOn(restored, "publishRemoteSnapshot");
    await synchronize(restarted);
    expect(publish).toHaveBeenCalledOnce();
    expect(restored.needsReconciliation()).toBe(false);
    await synchronize(restarted);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("does not report success or advance the timestamp when the final checkpoint fails", async () => {
    const checkpoint = vi.fn(async () => {});
    const { engine, db, statuses } = await harness(false, checkpoint);
    await synchronize(engine);
    const previous = db.getLastSuccessfulSync()!;
    statuses.length = 0;
    const clock = vi.spyOn(Date, "now").mockReturnValue(previous + 1000);
    try {
      checkpoint.mockImplementation(async () => {
        if (db.getLastSuccessfulSync() !== previous) throw new Error("ENOSPC");
      });
      await expect(synchronize(engine)).rejects.toMatchObject({ kind: "space" });
      expect(statuses.some(status => status.phase === "idle")).toBe(false);
      expect(db.getLastSuccessfulSync()).toBe(previous);
      expect(engine.isRunning()).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("reconciles a committed upload on restart when its completion checkpoint failed", async () => {
    let lastSnapshot: Uint8Array | undefined;
    let writesAfterUpload = 0;
    const checkpoint = vi.fn(async () => {});
    const { engine, vault, db, cloud, settings } = await harness(false, checkpoint);
    const upload = vi.spyOn(cloud.uploader, "upload");
    vault.putFile("one.md", "one");
    checkpoint.mockImplementation(async () => {
      if (upload.mock.calls.length) {
        writesAfterUpload++;
        throw new Error("ENOSPC");
      }
      lastSnapshot = db.export();
    });
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "space" });
    expect(writesAfterUpload).toBe(1);
    expect(upload).toHaveBeenCalledOnce();
    expect(db.listPendingTasks()).toEqual([]);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(lastSnapshot!));
    expect(reopened.recoverInterruptedTasks()).toBe(1);
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => {}, undefined, undefined, async () => cloud.quota);
    expect(reopened.needsReconciliation()).toBe(true);
    await synchronize(restarted);
    expect(reopened.needsReconciliation()).toBe(false);
    expect(upload).toHaveBeenCalledOnce();
    expect(reopened.listPendingTasks()).toEqual([]);
    expect(reopened.getBase("one.md")).toBeDefined();
  });

  it.each([false, true])("reconciles committed downloads after a shared checkpoint fails (edited=%s)", async edited => {
    const checkpoint = vi.fn(async () => {});
    const { engine, vault, db, cloud, settings } = await harness(false, checkpoint);
    const download = vi.spyOn(cloud.downloader, "download");
    const files = Array.from({ length: 5 }, (_, index) => index + ".png");
    for (const name of files) await cloud.putFile("/Obsidian/" + name, name);
    let persisted: Uint8Array | undefined;
    checkpoint.mockImplementation(async () => {
      if (download.mock.calls.length) throw new Error("ENOSPC");
      persisted = db.export();
    });
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "space" });
    expect(download).toHaveBeenCalledTimes(5);
    for (const name of files) expect(vault.text(name)).toBe(name);
    if (edited) vault.putFile("0.png", "after download");
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(persisted!));
    expect(reopened.recoverInterruptedTasks()).toBe(5);
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => {}, undefined, undefined, async () => cloud.quota);
    await synchronize(restarted);
    expect(download).toHaveBeenCalledTimes(edited ? 6 : 5);
    expect(reopened.listPendingTasks()).toEqual([]);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(edited ? 1 : 0);
    if (edited) expect(vault.text(reopened.listUnresolvedConflicts()[0]!.conflictPath)).toBe("after download");
    for (const name of files) {
      expect(vault.text(name)).toBe(name);
      expect(reopened.getBase(name)?.hash).toBeTruthy();
      expect(reopened.getBaseContent(name)).toBeUndefined();
    }
  });

  it("keeps the last remote index and baseline when cloud identity is unavailable", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.putFile("keep.md", "baseline");
    await synchronize(engine);
    const beforeSuccess = db.getLastSuccessfulSync();
    const beforeNodes = db.getRemoteNodes();
    const beforeBase = db.getBase("keep.md");
    vault.delete("keep.md");
    const original = cloud.api.call;
    vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === "File.getList") throw new CloudIdentityUnavailableError("trace-314");
      return original(method, input);
    });

    await expect(synchronize(engine)).rejects.toBeInstanceOf(CloudIdentityUnavailableError);

    expect(db.getLastSuccessfulSync()).toBe(beforeSuccess);
    expect(db.getRemoteNodes()).toEqual(beforeNodes);
    expect(db.getBase("keep.md")).toEqual(beforeBase);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(db.listFailedTasks()).toHaveLength(0);
    expect(cloud.paths()).toEqual(["keep.md"]);
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", message: "云端暂时不可用，等待重试" });
    expect(statuses.at(-1)?.message).not.toMatch(/314|eid invalid|trace-314/i);
  });

  it("does not mark a write as successful when cloud identity fails after planning", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.putFile("keep.md", "baseline");
    await synchronize(engine);
    const beforeSuccess = db.getLastSuccessfulSync();
    vault.putFile("new.md", "new content");
    vi.spyOn(cloud.uploader, "upload").mockRejectedValue(new CloudIdentityUnavailableError("trace-314"));

    await expect(synchronize(engine)).rejects.toBeInstanceOf(CloudIdentityUnavailableError);

    expect(db.getLastSuccessfulSync()).toBe(beforeSuccess);
    expect(db.listFailedTasks()).toEqual([]);
    expect(db.listPendingTasks()).toEqual(expect.arrayContaining([expect.objectContaining({ path: "new.md", state: "queued" })]));
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", message: "云端暂时不可用，等待重试" });
    expect(statuses.at(-1)?.message).not.toMatch(/314|eid invalid|trace-314/i);
  });

  it("completes synchronization without a user error after persistent cloud total discrepancies", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.putFile("local.md", "local upload");
    await cloud.putFile("/Obsidian/remote.md", "remote download");
    const call = cloud.api.call; let lists = 0;
    vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      const result = await call(method, input);
      if (method !== "File.getList") return result;
      lists++; expect(input.page_size).toBe(500);
      return { ...(result as object), total: 99 };
    });
    await synchronize(engine);
    expect(lists).toBe(4);
    expect(vault.text("remote.md")).toBe("remote download");
    // A missing name in an inconsistent listing could be an existing cloud file.
    expect(cloud.text("/Obsidian/local.md")).toBeUndefined();
    expect(db.getCursor("42:vault")?.snapshotComplete).toBe(false);
    expect(db.getBase("remote.md")).toBeDefined();
    cloud.api.call = call;
    await synchronize(engine);
    expect(cloud.text("/Obsidian/local.md")).toBe("local upload");
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", failed: 0 });
    expect(statuses.every(status => !status.lastError && status.phase !== "error")).toBe(true);
  });

  it.each(["a".repeat(255), "长".repeat(85)])("preserves the complete tree under a shortened directory conflict: %s", async original => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir(original); vault.mkdir(`${original}/nested`); vault.putFile(`${original}/nested/child.md`, "local child");
    await cloud.putFile(`/Obsidian/${original}`, "remote file");
    await synchronize(engine);
    const [conflict] = db.listUnresolvedConflicts();
    expect(conflict).toMatchObject({ originalPath: original, sourcePath: original, kind: "directory", nameShortened: true });
    expect(encoder.encode(conflict!.conflictPath).length).toBeLessThanOrEqual(255);
    expect(conflict!.conflictPath).toContain("(冲突文件夹-");
    expect(vault.text(`${conflict!.conflictPath}/nested/child.md`)).toBe("local child");
    expect(vault.text(original)).toBe("remote file"); expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(db.listUnresolvedConflicts()).toHaveLength(1); expect(cloud.paths()).toEqual(vault.paths());
  });

  it("does not overwrite a conflict destination that appears during preflight", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "local"); await cloud.putFile("/Obsidian/note.md", "remote");
    const originalStat = vault.adapter.stat;
    let occupied: string | undefined;
    const stat = vi.spyOn(vault.adapter, "stat").mockImplementation(async path => {
      if (path.includes("(冲突文件-")) {
        occupied = path; vault.putFile(path, "arrived during preflight");
      }
      return originalStat(path);
    });
    await expect(synchronize(engine)).rejects.toThrow();
    expect(occupied).toBeDefined(); expect(vault.text(occupied!)).toBe("arrived during preflight");
    expect(vault.text("note.md")).toBe("local"); expect(cloud.text("/Obsidian/note.md")).toBe("remote");
    expect(db.listUnresolvedConflicts()).toEqual([]);
    stat.mockRestore();
  });

  it("recovers a shortened conflict with its original naming metadata after shutdown", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    settings.deviceName = "命名设备";
    const original = "需求说明" + "长".repeat(73) + "最终版.md";
    vault.putFile(original, "local"); await cloud.putFile(`/Obsidian/${original}`, "remote");
    let planned: { conflictPath: string; conflictMetadata: { namedAt: number; nameShortened: boolean } } | undefined;
    vault.afterRename = (_source, destination) => {
      if (destination.includes("(冲突文件-")) {
        vault.afterRename = undefined; engine.cancel(); throw new Error("shutdown after preserving local");
      }
    };
    await engine.synchronize(false, async tasks => {
      planned = (tasks.find(task => task.path === original && task.kind === "download")!.payload as typeof planned);
      return new Set(tasks.map(task => task.id));
    });
    expect(planned?.conflictMetadata.nameShortened).toBe(true);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recoverInterruptedTasks(); reopened.makeRetryTasksRunnable();
    settings.deviceName = "重试时的新设备名";
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined);
    await synchronize(restarted);
    expect(reopened.listUnresolvedConflicts()).toEqual([expect.objectContaining({
      originalPath: original, sourcePath: original, conflictPath: planned!.conflictPath, kind: "file", deviceName: "命名设备",
      namedAt: planned!.conflictMetadata.namedAt, nameShortened: true,
    })]);
    expect(vault.text(planned!.conflictPath)).toBe("local");
    expect(vault.text(original)).toBe("remote");
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(restarted);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("preserves both sides when an extension leaves no room for a conflict name", async () => {
    const { vault, cloud, engine, db } = await harness();
    const original = `a.${"x".repeat(240)}`;
    vault.putFile(original, "local"); await cloud.putFile(`/Obsidian/${original}`, "remote");
    await expect(synchronize(engine)).rejects.toThrow("扩展名与冲突后缀");
    expect(vault.paths()).toEqual([original]); expect(vault.text(original)).toBe("local");
    expect(cloud.paths()).toEqual([original]); expect(cloud.text(`/Obsidian/${original}`)).toBe("remote");
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it.each([false, true])("protects invalid source names and their parent trees (directory=%s)", async directory => {
    const { vault, cloud, engine, db, statuses } = await harness();
    if (directory) { vault.mkdir("parent"); cloud.mkdir("/Obsidian/parent"); }
    const original = `${directory ? "parent/" : ""}${"a".repeat(256)}`;
    vault.putFile(original, "local"); await cloud.putFile(`/Obsidian/${original}`, "remote");
    await synchronize(engine);
    expect(vault.text(original)).toBe("local"); expect(cloud.text(`/Obsidian/${original}`)).toBe("remote");
    expect(db.listUnresolvedConflicts()).toEqual([]);
    expect(statuses.at(-1)?.fileFailures).toEqual(expect.arrayContaining([expect.objectContaining({ path: original })]));
  });

  it.each(["remote-file", "remote-deletion"])("leaves the local directory intact when a descendant full path fails preflight (%s)", async remoteState => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.mkdir("folder"); vault.mkdir("folder/nested"); vault.putFile("folder/nested/child.md", "base");
    await synchronize(engine);
    vault.putFile("folder/nested/child.md", "local edit");
    cloud.remove("/Obsidian/folder");
    if (remoteState === "remote-file") await cloud.putFile("/Obsidian/folder", "remote file");
    const originalStat = vault.adapter.stat;
    const failedTargets: string[] = [];
    const stat = vi.spyOn(vault.adapter, "stat").mockImplementation(async path => {
      if (path.includes("(冲突文件夹-") && path.endsWith("/nested/child.md")) {
        failedTargets.push(path); throw new Error("ENAMETOOLONG: descendant full path");
      }
      return originalStat(path);
    });
    await expect(synchronize(engine)).rejects.toThrow();
    expect(failedTargets).toHaveLength(1);
    expect(vault.text("folder/nested/child.md")).toBe("local edit");
    expect(vault.paths().some(path => path.includes("(冲突文件夹-"))).toBe(false);
    expect(db.listUnresolvedConflicts()).toEqual([]);
    if (remoteState === "remote-file") expect(cloud.text("/Obsidian/folder")).toBe("remote file");
    else expect(cloud.paths()).toEqual([]);
    const targetRoot = failedTargets[0]!.split("/")[0]!;
    stat.mockRestore(); db.retryFailedTasks();
    const restarted = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined);
    await synchronize(restarted);
    expect(vault.text(`${targetRoot}/nested/child.md`)).toBe("local edit");
    expect(db.listUnresolvedConflicts()).toEqual([expect.objectContaining({ conflictPath: targetRoot, kind: "directory" })]);
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it("protects a newly excluded descendant before a directory conflict executes", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    settings.filterRules = [{ id: "ignore", enabled: true, action: "exclude", pattern: "**/hidden.md", caseSensitive: false }];
    vault.mkdir("folder"); vault.putFile("folder/visible.md", "local");
    await cloud.putFile("/Obsidian/folder", "remote");
    const originalStat = vault.adapter.stat;
    const stat = vi.spyOn(vault.adapter, "stat").mockImplementation(async path => {
      if (path.includes("(冲突文件夹-") && path.endsWith("/hidden.md")) throw new Error("ENAMETOOLONG");
      return originalStat(path);
    });
    // An excluded child arriving after planning must block the directory conflict before any rename.
    await expect(engine.synchronize(false, async tasks => {
      vault.putFile("folder/hidden.md", "excluded");
      return new Set(tasks.map(task => task.id));
    })).resolves.toBe(true);
    expect(vault.text("folder/hidden.md")).toBe("excluded"); expect(vault.text("folder/visible.md")).toBe("local");
    expect(cloud.text("/Obsidian/folder")).toBe("remote"); expect(db.listUnresolvedConflicts()).toEqual([]);
    stat.mockRestore();
  });

  it("does not replace the original when saving its conflict copy fails", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "local"); await cloud.putFile("/Obsidian/note.md", "remote");
    const rename = vi.spyOn(vault, "rename").mockRejectedValueOnce(new Error("rename failed"));
    await expect(synchronize(engine)).rejects.toThrow();
    expect(vault.text("note.md")).toBe("local"); expect(cloud.text("/Obsidian/note.md")).toBe("remote");
    expect(db.listUnresolvedConflicts()).toEqual([]);
    rename.mockRestore();
  });

  it.each(["local", "remote"])("preserves both types after only the %s side replaces a tracked file with a directory", async changedSide => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("item.md", "original file"); await synchronize(engine);
    if (changedSide === "local") {
      vault.delete("item.md"); vault.mkdir("item.md"); vault.mkdir("item.md/nested");
      vault.putFile("item.md/nested/child.md", "local tree");
    } else {
      cloud.remove("/Obsidian/item.md"); cloud.mkdir("/Obsidian/item.md"); cloud.mkdir("/Obsidian/item.md/nested");
      await cloud.putFile("/Obsidian/item.md/nested/child.md", "remote tree");
    }
    await synchronize(engine);
    const copy = vault.paths().find(path => path.includes("(冲突文件") && !path.includes("/"))!;
    expect(copy).toBeDefined();
    if (changedSide === "local") {
      expect(copy).toMatch(/^item\.md \(冲突文件夹-/);
      expect(vault.text(`${copy}/nested/child.md`)).toBe("local tree");
      expect(vault.text("item.md")).toBe("original file");
    } else {
      expect(vault.text(copy)).toBe("original file"); expect(vault.text("item.md/nested/child.md")).toBe("remote tree");
    }
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(vault.paths().filter(path => path.includes("(冲突文件") && !path.includes("/"))).toHaveLength(1);
  });

  it("restores the full remotely edited tree after local directory deletion", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/unchanged.md", "base"); vault.putFile("folder/edited.md", "base");
    await synchronize(engine);
    vault.delete("folder"); await cloud.putFile("/Obsidian/folder/edited.md", "remote edit");
    await cloud.putFile("/Obsidian/folder/new.md", "remote new");
    await synchronize(engine);
    expect(vault.text("folder/unchanged.md")).toBe("base");
    expect(vault.text("folder/edited.md")).toBe("remote edit"); expect(vault.text("folder/new.md")).toBe("remote new");
    expect(vault.paths().some(path => path.includes("(冲突文件"))).toBe(false);
    expect(cloud.paths()).toEqual(vault.paths()); expect(db.listUnresolvedConflicts()).toHaveLength(0);
    await synchronize(engine); expect(cloud.paths()).toEqual(vault.paths());
  });

  it("downloads both versions to a second device without creating another conflict", async () => {
    const first = await harness();
    first.vault.putFile("note.md", "local"); await first.cloud.putFile("/Obsidian/note.md", "remote");
    await synchronize(first.engine);
    const second = await harness();
    const engine = new SyncEngine(second.vault as never, second.db, first.cloud.api as never, first.cloud.uploader as never,
      first.cloud.downloader as never, () => second.settings, "42:second", () => undefined);
    await synchronize(engine);
    expect(second.vault.paths()).toEqual(first.vault.paths());
    for (const path of first.vault.paths()) expect(second.vault.text(path)).toBe(first.vault.text(path));
    expect(second.db.listUnresolvedConflicts()).toHaveLength(0);
  });

  it("reuses an existing conflict path unchanged and resolves a naming collision with a sequence", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "local"); await cloud.putFile("/Obsidian/note.md", "remote");
    // A previously saved task can carry an older naming format.
    db.enqueue({ id: "legacy-conflict", kind: "download", path: "note.md",
      payload: { conflict: true, conflictPath: "旧名称 (conflict-旧设备-20200101-000000).md" } });
    await synchronize(engine);
    const oldCopy = "旧名称 (conflict-旧设备-20200101-000000).md";
    expect(vault.text(oldCopy)).toBe("local"); expect(cloud.text(`/Obsidian/${oldCopy}`)).toBe("local");
    vault.putFile("note.md", "local second edit"); await cloud.putFile("/Obsidian/note.md", "remote second edit");
    const { buildConflictPath } = await import("../src/domain/paths.js");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 11, 4, 23, 13));
      const occupied = buildConflictPath("note.md", "电脑", new Date(), 0);
      const sequenced = buildConflictPath("note.md", "电脑", new Date(), 1);
      const settings = { ...DEFAULT_SETTINGS, deviceName: "电脑", remoteRoot: "/Obsidian/", ownerQid: "42" };
      const renamedEngine = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never,
        cloud.downloader as never, () => settings, "42:vault", () => undefined);
      vault.putFile(occupied, "existing file"); await cloud.putFile(`/Obsidian/${occupied}`, "existing file");
      await synchronize(renamedEngine);
      expect(vault.text(occupied)).toBe("existing file"); expect(vault.text(sequenced)).toBe("local second edit");
      expect(cloud.paths()).toEqual(vault.paths());
    } finally { vi.useRealTimers(); }
  });


  it("converges identical edits without copies and only copies a conflicting leaf", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("notes"); cloud.mkdir("/Obsidian/notes");
    for (const name of ["same.md", "different.md", "unchanged.md"]) {
      vault.putFile(`notes/${name}`, "base"); await cloud.putFile(`/Obsidian/notes/${name}`, "base");
    }
    await synchronize(engine);
    vault.putFile("notes/same.md", "same edit"); await cloud.putFile("/Obsidian/notes/same.md", "same edit");
    vault.putFile("notes/different.md", "local edit"); await cloud.putFile("/Obsidian/notes/different.md", "remote edit");
    await synchronize(engine);
    const copies = vault.paths().filter(path => path.includes("(冲突文件"));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^notes\/different \(冲突文件-/);
    expect(vault.text(copies[0]!)).toBe("local edit");
    expect(vault.text("notes/same.md")).toBe("same edit");
    expect(db.getBase("notes/same.md")?.hash).toBe(cloud.entries.get("/Obsidian/notes/same.md")?.hash);
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it.each(["长".repeat(84) + ".md", "é".repeat(126) + ".md"])("shortens long conflict names and keeps extension: %s", async name => {
    const { vault, cloud, engine } = await harness();
    vault.putFile(name, "local"); await cloud.putFile(`/Obsidian/${name}`, "remote");
    await synchronize(engine);
    const copy = vault.paths().find(path => path.includes("(冲突文件"))!;
    expect(encoder.encode(copy).length).toBeLessThanOrEqual(255);
    expect(copy).toMatch(/ \(冲突文件-.*\)\.md$/);
    expect(vault.text(copy)).toBe("local");
    expect(vault.text(name)).toBe("remote");
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it.each(["download", "commit", "upload", "cancel", "preserve"])("keeps both versions and resumes after %s failure with the persisted path", async failure => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.putFile("note.md", "local"); await cloud.putFile("/Obsidian/note.md", "remote");
    let copy: string | undefined;
    const download = vi.spyOn(cloud.downloader, "download");
    if (failure === "download") download.mockRejectedValueOnce(new Error("download failed"));
    if (failure === "cancel") download.mockImplementationOnce(async () => { engine.cancel(); throw new Error("cancelled download"); });
    if (failure === "commit") vault.failAtomicReplacement = true;
    if (failure === "preserve") vault.afterRename = (_source, destination) => {
      if (destination.includes("(冲突文件")) { vault.afterRename = undefined; engine.cancel(); throw new Error("shutdown after preserving local"); }
    };
    const run = engine.synchronize(false, async tasks => {
      copy = (tasks.find(task => task.path === "note.md" && task.kind === "download")?.payload as { conflictPath?: string }).conflictPath;
      if (failure === "upload") cloud.failUploadPath = `/Obsidian/${copy}`;
      return new Set(tasks.map(task => task.id));
    });
    if (failure === "cancel" || failure === "preserve") await run; else await expect(run).rejects.toThrow();
    expect(copy).toBeDefined();
    expect([vault.text("note.md"), vault.text(copy!)]).toContain("local");
    if (failure === "download" || failure === "cancel") {
      expect(vault.text("note.md")).toBe("local"); expect(vault.text(copy!)).toBeUndefined();
    }
    cloud.failUploadPath = undefined; download.mockRestore();
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recoverInterruptedTasks(); reopened.makeRetryTasksRunnable();
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined);
    await restarted.synchronize(true, async tasks => new Set(tasks.map(task => task.id)));
    expect(vault.text("note.md")).toBe("remote"); expect(vault.text(copy!)).toBe("local");
    expect(cloud.text(`/Obsidian/${copy}`)).toBe("local");
    expect(vault.paths().filter(path => path.includes("(冲突文件"))).toEqual([copy]);
    expect(vault.paths().some(path => path.includes(".yunpan-sync-"))).toBe(false);
    await synchronize(restarted);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it.each(["note.md", "remote.md"])("preserves a changed local type during a known rename to %s", async remoteName => {
    const { vault, cloud, engine } = await harness();
    vault.mkdir("note.md"); vault.putFile("note.md/child.md", "base");
    cloud.mkdir("/Obsidian/note.md"); await cloud.putFile("/Obsidian/note.md/child.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getAbstractFileByPath("note.md")!, "local.md"); engine.recordRename("note.md", "local.md");
    vault.delete("local.md"); vault.putFile("local.md", "local file");
    if (remoteName !== "note.md") cloud.rename("/Obsidian/note.md", `/Obsidian/${remoteName}`);
    await synchronize(engine);
    const copy = vault.paths().find(path => path.includes("(冲突文件"))!;
    expect(vault.text(copy)).toBe("local file"); expect(vault.text(`${remoteName}/child.md`)).toBe("base");
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(vault.paths().filter(path => path.includes("(冲突文件"))).toHaveLength(1);
  });

  it("restores a remotely modified file after local deletion without an empty copy", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base"); await synchronize(engine);
    vault.delete("note.md"); await cloud.putFile("/Obsidian/note.md", "remote edit");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["note.md"]); expect(vault.text("note.md")).toBe("remote edit");
    expect(db.listUnresolvedConflicts()).toHaveLength(0);
    vault.delete("note.md"); cloud.remove("/Obsidian/note.md"); await synchronize(engine);
    expect(db.getBase("note.md")).toBeUndefined(); expect(vault.paths()).toEqual([]);
  });

  it("preserves changed descendants when the remote parent directory was deleted", async () => {
    const { vault, cloud, engine } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base"); await synchronize(engine);
    vault.putFile("folder/note.md", "local edit"); cloud.remove("/Obsidian/folder");
    await synchronize(engine);
    expect([...vault.entries.values()].some(entry => entry.kind === "file" && decoder.decode(entry.data) === "local edit")).toBe(true);
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it.each(["both", "old-only", "new-only"])("recovers an Android case rename with %s cached spellings and a lost event", async cache => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.caseInsensitive = true;
    vault.putFile("note.md", "keep"); await synchronize(engine);
    const nid = db.getBase("note.md")!.nid;
    const old = vault.getFileByPath("note.md")!;
    // A user/OS rename that has reached disk, with Obsidian's old TFile still alive.
    const content = vault.entries.get("note.md")!;
    vault.entries.delete("note.md"); vault.entries.set("Note.md", content);
    const current = vault.getFileByPath("Note.md")!;
    vault.loadedFilesOverride = cache === "both" ? [old, current] : [cache === "old-only" ? old : current];
    vault.useCachedLookups = true;
    const trash = vi.spyOn(vault, "trash");
    const remove = vi.spyOn(vault.adapter, "remove");

    await synchronize(engine);
    await synchronize(engine); // still stale: no extra tasks or conflict copies
    expect(vault.paths()).toEqual(["Note.md"]);
    expect(vault.text("Note.md")).toBe("keep");
    expect(cloud.paths()).toEqual(["Note.md"]);
    expect(cloud.entries.get("/Obsidian/Note.md")!.nid).toBe(nid);
    expect(trash).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(db.listPendingTasks()).toEqual([]); expect(db.listUnresolvedConflicts()).toEqual([]);
    expect(statuses.at(-1)?.phase).toBe("idle");
  });

  it.each(["upload", "download", "delete", "local-rename"] as const)("replans a stale %s task against the real Android file", async kind => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true;
    vault.putFile("note.md", "base"); await synchronize(engine);
    const base = db.getBase("note.md")!;
    const old = vault.getFileByPath("note.md")!;
    vault.entries.set("Note.md", vault.entries.get("note.md")!); vault.entries.delete("note.md");
    if (kind === "upload") vault.putFile("Note.md", "local edit");
    if (kind === "download") await cloud.putFile("/Obsidian/note.md", "remote edit");
    db.enqueue({ id: "stale-case-task", kind: kind === "delete" ? "download" : kind,
      path: "note.md", nid: base.nid, payload: { base, local: base,
        ...(kind === "delete" ? { remoteDeleted: true } : {}),
        ...(kind === "local-rename" ? { destination: "obsolete.md", remote: base } : {}) } });
    db.failTask("stale-case-task", "missing old cache path");
    vault.loadedFilesOverride = [old, vault.getFileByPath("Note.md")!]; vault.useCachedLookups = true;
    await synchronize(engine);
    expect(vault.text("Note.md")).toBe(kind === "upload" ? "local edit" : kind === "download" ? "remote edit" : "base");
    expect(cloud.paths()).toEqual(["Note.md"]);
    expect(vault.paths()).toEqual(["Note.md"]);
    expect(db.listPendingTasks()).toEqual([]);
    await synchronize(engine);
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it("automatically retries a valid persisted cloud rename with a stale local source spelling", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("note.md", "keep"); await synchronize(engine);
    const base = db.getBase("note.md")!;
    const old = vault.getFileByPath("note.md")!;
    vault.entries.set("Note.md", vault.entries.get("note.md")!); vault.entries.delete("note.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/Remote.md");
    db.enqueue({ id: "old-local-rename", kind: "local-rename", path: "note.md", nid: base.nid,
      payload: { destination: "Remote.md", base, local: base, remote: base } });
    db.failTask("old-local-rename", "missing old path");
    vault.loadedFilesOverride = [old, vault.getFileByPath("Note.md")!]; vault.useCachedLookups = true;
    await synchronize(engine); await synchronize(engine);
    expect(vault.paths()).toEqual(["Remote.md"]); expect(vault.text("Remote.md")).toBe("keep");
    expect(cloud.paths()).toEqual(["Remote.md"]); expect(db.listPendingTasks()).toEqual([]);
  });

  it("recovers a case-renamed folder and all children after reopening the database", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.caseInsensitive = true;
    vault.mkdir("folder"); vault.mkdir("folder/sub"); vault.putFile("folder/sub/keep.md", "keep");
    await synchronize(engine);
    const old = vault.getAllLoadedFiles();
    for (const [path, entry] of [...vault.entries]) {
      vault.entries.delete(path); vault.entries.set(path.replace(/^folder/, "Folder"), entry);
    }
    // The new folder has been cached, while its descendants still carry old paths.
    vault.loadedFilesOverride = [...old, vault.getAbstractFileByPath("Folder")!]; vault.useCachedLookups = true;
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export())); reopened.recoverInterruptedTasks();
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined, undefined, undefined, async () => cloud.quota);
    await synchronize(restarted); await synchronize(restarted);
    expect(vault.text("Folder/sub/keep.md")).toBe("keep");
    expect(vault.paths()).toEqual(["Folder", "Folder/sub", "Folder/sub/keep.md"]);
    expect(cloud.paths()).toEqual(vault.paths());
    expect(reopened.listPendingTasks()).toEqual([]); expect(reopened.listUnresolvedConflicts()).toEqual([]);
  });

  it("downloads a remote case rename while stale cache aliases survive", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("note.md", "base"); await synchronize(engine);
    vault.loadedFilesOverride = [vault.getFileByPath("note.md")!, new TestFile("Note.md", vault.getFileByPath("note.md")!.stat)];
    vault.useCachedLookups = true;
    cloud.rename("/Obsidian/note.md", "/Obsidian/Note.md");
    await cloud.putFile("/Obsidian/Note.md", "remote edit");
    const cachedRename = vi.spyOn(vault, "rename");
    await synchronize(engine); await synchronize(engine);
    expect(vault.paths()).toEqual(["Note.md"]); expect(vault.text("Note.md")).toBe("remote edit");
    expect(vault.getAllLoadedFiles().filter(file => pathKeyForTest(file.path) === pathKeyForTest("Note.md"))).toHaveLength(1);
    expect(vault.getAllLoadedFiles().some(file => file.path === "note.md")).toBe(false);
    expect(cloud.paths()).toEqual(["Note.md"]); expect(db.listPendingTasks()).toEqual([]);
    expect(cachedRename).toHaveBeenCalled();
  });

  it("removes a stale case alias from Obsidian cache objects without deleting the disk file", async () => {
    const { vault, engine } = await harness();
    vault.caseInsensitive = true;
    vault.putFile("note.md", "keep");
    const current = vault.getFileByPath("note.md")!;
    const stale = new TestFile("Note.md", current.stat);
    const parent = new TestFolder("");
    (parent as unknown as { children: TAbstractFile[] }).children = [current, stale];
    Object.assign(current, { parent });
    Object.assign(stale, { parent });
    const fileMap = new Map<unknown, unknown>([["note.md", current], ["Note.md", stale]]);
    Object.assign(vault as unknown as object, { fileMap });

    const removed = (engine as unknown as { removeStaleCachedObject(file: TAbstractFile): boolean })
      .removeStaleCachedObject(stale);

    expect(removed).toBe(true);
    expect(parent.children).toEqual([current]);
    expect(fileMap.has("Note.md")).toBe(false);
    expect(vault.text("note.md")).toBe("keep");
  });

  it("finishes an Android user rename when the filesystem kept the old spelling", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("note.md", "keep"); await synchronize(engine);
    const old = vault.getFileByPath("note.md")!;
    vault.loadedFilesOverride = [old, new TestFile("Note.md", old.stat)]; vault.useCachedLookups = true;
    engine.recordRename("note.md", "Note.md");
    await synchronize(engine); await synchronize(engine);
    expect(vault.paths()).toEqual(["Note.md"]); expect(vault.text("Note.md")).toBe("keep");
    expect(cloud.paths()).toEqual(["Note.md"]); expect(db.listPendingTasks()).toEqual([]);
  });

  it("keeps both versions when Android and cloud rename to different case spellings", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("note.md", "keep"); await synchronize(engine);
    const old = vault.getFileByPath("note.md")!;
    vault.entries.set("Note.md", vault.entries.get("note.md")!); vault.entries.delete("note.md");
    engine.recordRename("note.md", "Note.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/NOTE.md");
    await cloud.putFile("/Obsidian/NOTE.md", "cloud edit");
    vault.loadedFilesOverride = [old, vault.getFileByPath("Note.md")!]; vault.useCachedLookups = true;
    await synchronize(engine); await synchronize(engine);
    const copy = db.listUnresolvedConflicts()[0]?.conflictPath;
    expect(copy).toBeDefined(); expect(vault.text(copy!)).toBe("keep");
    expect(vault.text("NOTE.md")).toBe("cloud edit");
    expect(cloud.paths()).toEqual(vault.paths()); expect(db.listPendingTasks()).toEqual([]);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("preserves a local case rename if the remote file was deleted", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("note.md", "keep"); await synchronize(engine);
    const old = vault.getFileByPath("note.md")!;
    vault.entries.set("Note.md", vault.entries.get("note.md")!); vault.entries.delete("note.md");
    cloud.remove("/Obsidian/note.md");
    vault.loadedFilesOverride = [old, vault.getFileByPath("Note.md")!];
    await synchronize(engine);
    const copy = db.listUnresolvedConflicts()[0]?.conflictPath;
    expect(copy).toBeDefined(); expect(vault.text(copy!)).toBe("keep");
    expect(cloud.text(`/Obsidian/${copy}`)).toBe("keep");
    await synchronize(engine); // original cache remains stale after the conflict split
    expect(vault.text(copy!)).toBe("keep"); expect(cloud.text(`/Obsidian/${copy}`)).toBe("keep");
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("still propagates a real remote deletion when the disk name did not change", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.caseInsensitive = true; vault.putFile("Note.md", "base"); await synchronize(engine);
    vault.loadedFilesOverride = [vault.getFileByPath("Note.md")!, new TestFile("note.md", vault.getFileByPath("Note.md")!.stat)];
    vault.useCachedLookups = true; cloud.remove("/Obsidian/Note.md");
    await synchronize(engine);
    expect(vault.paths()).toEqual([]); expect(cloud.paths()).toEqual([]);
    await synchronize(engine); // stale cached TFiles must not bring the deleted file back
    expect(vault.paths()).toEqual([]); expect(db.listPendingTasks()).toEqual([]);
  });

  it("stops safely on an unreadable adapter directory instead of trusting duplicate cache entries", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("Note.md", "keep");
    vault.loadedFilesOverride = [vault.getFileByPath("Note.md")!, new TestFile("note.md", vault.getFileByPath("Note.md")!.stat)];
    vault.adapter.list = async () => { throw new Error("directory unavailable"); };
    await expect(synchronize(engine)).rejects.toThrow("directory unavailable");
    expect(vault.text("Note.md")).toBe("keep"); expect(cloud.paths()).toEqual([]);
  });

  it("reports only a real on-disk case collision", async () => {
    const { vault, engine } = await harness();
    vault.putFile("Note.md", "one"); vault.putFile("note.md", "two");
    await expect(synchronize(engine)).rejects.toThrow("case-insensitive path collision");
    expect(vault.text("Note.md")).toBe("one"); expect(vault.text("note.md")).toBe("two");
  });

  it("skips workspace content before reading or transferring it, while syncing other config", async () => {
    const { vault, cloud, engine, settings, db } = await harness();
    settings.syncObsidianConfig = true;
    vault.mkdir(".obsidian"); cloud.mkdir("/Obsidian/.obsidian");
    for (const { pattern } of WORKSPACE_FILTER_RULES) {
      vault.putFile(pattern, "local layout");
      await cloud.putFile(`/Obsidian/${pattern}`, "remote layout");
    }
    vault.putFile(".obsidian/hotkeys.json", "local config");
    await cloud.putFile("/Obsidian/.obsidian/appearance.json", "remote config");
    const read = vi.spyOn(vault.adapter, "readBinary");
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    await synchronize(engine);
    for (const { pattern } of WORKSPACE_FILTER_RULES) {
      expect(read.mock.calls.some(([path]) => path === pattern)).toBe(false);
      expect(upload.mock.calls.some(([input]) => input.path === `/Obsidian/${pattern}`)).toBe(false);
      expect(download.mock.calls.some(([input]) => input.path === `/Obsidian/${pattern}`)).toBe(false);
      expect(vault.text(pattern)).toBe("local layout");
      expect(cloud.text(`/Obsidian/${pattern}`)).toBe("remote layout");
    }
    expect(cloud.text("/Obsidian/.obsidian/hotkeys.json")).toBe("local config");
    expect(vault.text(".obsidian/appearance.json")).toBe("remote config");
    expect(db.listFailedTasks()).toEqual([]);
  });

  it.each(["local", "remote"])("preserves excluded workspace files and baselines when the %s parent disappears", async side => {
    const { vault, cloud, engine, settings, db } = await harness();
    settings.syncObsidianConfig = true;
    settings.filterRules = settings.filterRules.filter(rule => !rule.id.startsWith("workspace-v1-"));
    vault.mkdir(".obsidian");
    for (const { pattern } of WORKSPACE_FILTER_RULES) vault.putFile(pattern, "layout");
    await synchronize(engine);
    const bases = WORKSPACE_FILTER_RULES.map(({ pattern }) => db.getBase(pattern));
    expect(bases.every(Boolean)).toBe(true);
    Object.assign(settings, normalizeSettings({ ...settings, workspaceFilterVersion: 0 }));
    if (side === "local") vault.delete(".obsidian"); else cloud.remove("/Obsidian/.obsidian");
    await synchronize(engine);
    for (const [index, { pattern }] of WORKSPACE_FILTER_RULES.entries()) {
      expect(side === "local" ? cloud.text(`/Obsidian/${pattern}`) : vault.text(pattern)).toBe("layout");
      expect(db.getBase(pattern)).toEqual(bases[index]);
    }
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listFailedTasks()).toEqual([]);
  });

  it("retires historical workspace transfers without new failures", async () => {
    const { vault, cloud, engine, settings, db } = await harness();
    settings.syncObsidianConfig = true;
    vault.mkdir(".obsidian"); cloud.mkdir("/Obsidian/.obsidian");
    for (const [index, { pattern }] of WORKSPACE_FILTER_RULES.entries()) {
      vault.putFile(pattern, "local layout");
      const nid = await cloud.putFile(`/Obsidian/${pattern}`, "remote layout");
      db.enqueue({ id: `workspace-upload-${index}`, kind: "upload", path: pattern, payload: { local: { kind: "file", size: 12 } } });
      db.enqueue({ id: `workspace-download-${index}`, kind: "download", path: pattern, nid, payload: {} });
    }
    await synchronize(engine);
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listFailedTasks()).toEqual([]);
    for (const { pattern } of WORKSPACE_FILTER_RULES) {
      expect(vault.text(pattern)).toBe("local layout");
      expect(cloud.text(`/Obsidian/${pattern}`)).toBe("remote layout");
    }
  });

  it("resumes workspace synchronization after disabling its default exclusions", async () => {
    const { vault, cloud, engine, settings } = await harness();
    settings.syncObsidianConfig = true;
    vault.mkdir(".obsidian");
    for (const { pattern } of WORKSPACE_FILTER_RULES) vault.putFile(pattern, "layout");
    await synchronize(engine);
    settings.filterRules = settings.filterRules.map(rule => rule.id.startsWith("workspace-v1-") ? { ...rule, enabled: false } : rule);
    await synchronize(engine);
    for (const { pattern } of WORKSPACE_FILTER_RULES) expect(cloud.text(`/Obsidian/${pattern}`)).toBe("layout");
  });

  it("replans ordinary files changed during upload without a permanent failure", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "original");
    await synchronize(engine);
    let changed = false;
    const upload = cloud.uploader.upload.bind(cloud.uploader);
    vi.spyOn(cloud.uploader, "upload").mockImplementation(async input => {
      const result = await upload(input);
      if (!changed) {
        changed = true;
        vault.putFile("note.md", "changed during transfer");
      }
      return result;
    });
    vault.putFile("note.md", "next local version");
    await synchronize(engine);
    expect(db.listFailedTasks()).toEqual([]);
    expect(vault.text("note.md")).toBe("next local version");
    expect(cloud.text("/Obsidian/note.md")).toBe("next local version");
  });

  it("reports structural operations as completed synchronization items", async () => {
    const { vault, cloud, engine, statuses } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);

    await vault.rename(vault.getFileByPath("note.md")!, "renamed.md");
    engine.recordRename("note.md", "renamed.md");
    await synchronize(engine);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", operationTotal: 1, operationCompleted: 1 });
    expect(cloud.text("/Obsidian/renamed.md")).toBe("base");

    vault.delete("renamed.md");
    await synchronize(engine);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", operationTotal: 1, operationCompleted: 1 });
    expect(cloud.entries.has("/Obsidian/renamed.md")).toBe(false);
  });

  it("synchronizes uploads, edits, downloads and local deletions", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("upload.md", "upload");
    await cloud.putFile("/Obsidian/download.md", "download");
    await synchronize(engine);

    vault.putFile("upload.md", "updated local");
    await cloud.putFile("/Obsidian/download.md", "updated remote content");
    await synchronize(engine);

    cloud.remove("/Obsidian/download.md");
    await synchronize(engine);
    expect(vault.text("download.md")).toBeUndefined();
  });

  it.each([
    { directory: false, idleRounds: 0 }, { directory: true, idleRounds: 0 },
    { directory: false, idleRounds: 3 }, { directory: true, idleRounds: 3 },
  ])("downloads a recycle-bin restore with the original nid (directory=$directory, idleRounds=$idleRounds)", async ({ directory, idleRounds }) => {
    const { vault, cloud, engine, db } = await harness();
    const root = directory ? "folder" : "note.md";
    const file = directory ? "folder/nested/note.md" : root;
    if (directory) { vault.mkdir(root); vault.mkdir("folder/nested"); }
    vault.putFile(file, "restored content");
    await synchronize(engine);
    const originals = [...cloud.entries.values()].filter(entry => entry.path === `/Obsidian/${root}` || entry.path.startsWith(`/Obsidian/${root}/`));
    const nid = cloud.entries.get(`/Obsidian/${file}`)!.nid;
    vault.delete(root);
    await synchronize(engine);
    expect(cloud.entries.has(`/Obsidian/${root}`)).toBe(false);
    expect(db.getBase(root)).toBeUndefined(); expect(db.getBase(file)).toBeUndefined();
    const recycleCalls = cloud.calls.filter(method => method === "File.syncRecycle").length;
    expect(recycleCalls).toBe(1);
    for (let i = 0; i < idleRounds; i++) await synchronize(engine);
    // Recycle-bin restores retain identities but advance the restored nodes' versions.
    for (const entry of originals) cloud.entries.set(entry.path, { ...entry, version: ++cloud.version });

    await synchronize(engine);
    await synchronize(engine);

    expect(vault.text(file)).toBe("restored content");
    expect(db.getBase(file)?.nid).toBe(nid);
    expect(cloud.calls.filter(method => method === "File.syncRecycle")).toHaveLength(recycleCalls);
    expect(cloud.paths()).toEqual(vault.paths()); expect(db.listPendingTasks()).toEqual([]);
    db.close();
  });

  it.each([false, true])("protects delayed delete indexes across several rounds and then accepts a restore (unrelated changes=%s)", async unrelatedChanges => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base"); await synchronize(engine);
    const original = cloud.entries.get("/Obsidian/note.md")!;
    const call = cloud.api.call;
    let recycles = 0;
    const api = vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      // Model successful recycle requests whose deletions are still absent from list responses.
      if (method === "File.syncRecycle") { recycles++; return {}; }
      return call(method, input);
    });
    const download = vi.spyOn(cloud.downloader, "download");
    vault.delete("note.md");
    for (let round = 0; round < 4; round++) {
      if (unrelatedChanges) await cloud.putFile("/Elsewhere/upload.md", `other-${round}`);
      await synchronize(engine);
      expect(vault.text("note.md")).toBeUndefined(); expect(db.getBase("note.md")).toBeUndefined();
      expect(recycles).toBe(round + 1);
    }
    expect(download).not.toHaveBeenCalled();
    cloud.entries.set(original.path, { ...original, version: ++cloud.version });

    await synchronize(engine);
    await synchronize(engine);

    expect(vault.text("note.md")).toBe("base"); expect(recycles).toBe(4);
    expect(download).toHaveBeenCalledTimes(1);
    expect(db.listPendingTasks()).toEqual([]);
    api.mockRestore(); download.mockRestore(); db.close();
  });

  it("synchronizes moves and remote renames", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("old.md", "contents");
    await synchronize(engine);
    vault.mkdir("archive");
    await vault.rename(vault.getFileByPath("old.md")!, "archive/moved.md");
    engine.recordRename("old.md", "archive/moved.md");
    await synchronize(engine);

    cloud.rename("/Obsidian/archive/moved.md", "/Obsidian/archive/new.md");
    await synchronize(engine);
  });

  it("creates conflict copies", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("conflict.md", "base");
    await synchronize(engine);
    vault.putFile("conflict.md", "local edit");
    await cloud.putFile("/Obsidian/conflict.md", "remote edit");
    await synchronize(engine);
    const copy = vault.paths().find(path => path.startsWith("conflict (冲突文件-"));
    expect(copy).toBeDefined();
  });

  it.each(["upload", "download"] as const)("preserves interrupted %s tasks without pausing automatic mode", async direction => {
    const { vault, cloud, engine, db, settings, statuses } = await harness();
    vault.putFile("done.md", "already synchronized");
    await synchronize(engine);
    for (let i = 0; i < 8; i++) {
      if (direction === "upload") vault.putFile(`pending${i}.md`, `contents ${i}`);
      else await cloud.putFile(`/Obsidian/pending${i}.md`, `contents ${i}`);
    }
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    const disconnect = async () => {
      interruptSyncForDisconnect(engine);
      throw new Error("request aborted");
    };
    if (direction === "upload") upload.mockImplementationOnce(disconnect);
    else download.mockImplementationOnce(disconnect);
    expect(await engine.synchronize()).toBe(false);
    expect(settings.paused).toBe(false);
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", message: "网络已断开，同步已暂停", failed: 0 });
    expect(db.listPendingTasks().length).toBeGreaterThan(0);
    expect(db.listPendingTasks().every(task => task.state === "queued" && task.attempt === 0)).toBe(true);
    await resumeSyncAfterReconnect(() => settings.paused, engine, () => synchronize(engine));
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
    for (let i = 0; i < 8; i++) {
      expect(direction === "upload" ? cloud.text(`/Obsidian/pending${i}.md`) : vault.text(`pending${i}.md`)).toBe(`contents ${i}`);
    }
    expect(upload.mock.calls.some(([input]) => input.path.endsWith("/done.md"))).toBe(false);
    expect(download.mock.calls.some(([input]) => input.path.endsWith("/done.md"))).toBe(false);
  });

  it("treats an aborted metadata request after disconnect as an interruption rather than a failure", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    await synchronize(engine);
    vault.putFile("offline.md", "resume metadata");
    vi.spyOn(cloud.api, "call").mockImplementationOnce(async () => {
      interruptSyncForDisconnect(engine);
      throw new Error("request aborted");
    });
    await expect(engine.synchronize()).resolves.toBe(false);
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", message: "网络已断开，同步已暂停", failed: 0, lastError: undefined });
    await resumeSyncAfterReconnect(() => false, engine, () => synchronize(engine));
    expect(cloud.text("/Obsidian/offline.md")).toBe("resume metadata");
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
  });

  it("releases delayed retries on reconnect without spending attempts while disconnected", async () => {
    const { vault, cloud, db, settings, statuses } = await harness();
    vault.putFile("retry.md", "pending retry");
    let interrupt = true;
    const engine = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never, cloud.downloader as never,
      () => settings, "42:vault", status => {
        statuses.push(status);
        if (interrupt && status.phase === "retry-wait") { interrupt = false; interruptSyncForDisconnect(engine); }
      }, undefined, undefined, async () => cloud.quota, { retryDelay: () => 60_000 });
    const upload = vi.spyOn(cloud.uploader, "upload").mockRejectedValueOnce(new Error("network timeout"));
    await synchronize(engine);
    expect(upload).toHaveBeenCalledOnce();
    expect(db.listPendingTasks()[0]).toMatchObject({ state: "retry", attempt: 1 });
    expect(db.listPendingTasks()[0]!.nextRunAt).toBeGreaterThan(Date.now());
    expect(db.listFailedTasks().filter(task => task.state === "failed")).toEqual([]);
    await resumeSyncAfterReconnect(() => false, engine, () => synchronize(engine));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(cloud.text("/Obsidian/retry.md")).toBe("pending retry");
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
  });

  it.each(["upload", "download"])("continues queued %s tasks on the same engine after stopping", async direction => {
    const { vault, cloud, engine, db, settings, statuses } = await harness();
    vault.putFile("already.md", "completed before stopping");
    await synchronize(engine);
    for (let i = 0; i < 8; i++) {
      if (direction === "upload") vault.putFile(`pending${i}.md`, `contents ${i}`);
      else await cloud.putFile(`/Obsidian/pending${i}.md`, `contents ${i}`);
    }
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    const stop = async () => {
      settings.paused = true;
      engine.cancel();
      throw new Error("request aborted");
    };
    if (direction === "upload") upload.mockImplementationOnce(stop);
    else download.mockImplementationOnce(stop);
    expect(await engine.synchronize()).toBe(false);
    await engine.waitForIdle();
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", message: "同步已停止", failed: 0 });
    const pending = db.listPendingTasks();
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every(task => task.state === "queued" && task.attempt === 0)).toBe(true);
    expect(vault.text("already.md")).toBe("completed before stopping");

    settings.paused = false;
    engine.resumePendingRetries();
    expect(await engine.synchronize()).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", message: "同步完成" });
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
    for (let i = 0; i < 8; i++) {
      expect(direction === "upload" ? cloud.text(`/Obsidian/pending${i}.md`) : vault.text(`pending${i}.md`)).toBe(`contents ${i}`);
    }
    expect(upload.mock.calls.some(([input]) => input.path.endsWith("/already.md"))).toBe(false);
    expect(download.mock.calls.some(([input]) => input.path.endsWith("/already.md"))).toBe(false);
  });

  it.each(["pause", "disconnect"] as const)("reuses verified download blocks when resuming after %s", async interruption => {
    const { vault, cloud, db, settings, statuses } = await harness();
    const contents = "a".repeat(150_000);
    const nid = await cloud.putFile("/Obsidian/book.mobi", contents);
    const bytes = encoder.encode(contents);
    const hash = (await cloudFileHashes(bytes)).fileHash;
    const reads: number[] = [];
    let interrupt = true;
    const api = { call: async <T>(method: string, input: Record<string, unknown>): Promise<T> => {
      if (method === "Sync.getDownloadInfo") return { https: "https://down1.yunpan.360.cn/intf.php",
        fhash: hash, fsize: bytes.length, chunk_size: 50_000 } as T;
      return cloud.api.call<T>(method, input);
    } };
    const store = { callJson: vi.fn(), download: async (_method: string, _input: unknown, range?: { start: number; end: number }) => {
      reads.push(range!.start);
      if (interrupt && range!.start === 50_000) {
        interrupt = false;
        if (interruption === "pause") { settings.paused = true; engine.cancel(); }
        else interruptSyncForDisconnect(engine);
        throw new Error("request aborted");
      }
      return bytes.slice(range!.start, range!.end + 1);
    } };
    const downloader = new DownloadMachine(api as never, () => store);
    const engine = new SyncEngine(vault as never, db, api as never, cloud.uploader as never, downloader,
      () => settings, "42:vault", status => statuses.push(status), undefined, undefined, async () => cloud.quota);
    await synchronize(engine);
    expect(statuses.at(-1)).toMatchObject({ phase: "paused", failed: 0 });
    expect(reads).toEqual([0, 50_000]);
    const task = db.listPendingTasks().find(task => task.nid === nid)!;
    expect(task).toMatchObject({ state: "queued", attempt: 0 });
    expect(db.downloadBlock(task.id, 0)).toBeDefined();
    expect(vault.text("book.mobi")).toBeUndefined();

    reads.length = 0;
    settings.paused = false;
    engine.resumePendingRetries();
    expect(await engine.synchronize()).toBe(true);
    expect(reads).toEqual([50_000, 100_000]);
    expect(vault.text("book.mobi")).toBe(contents);
    expect(db.downloadStates()).toEqual([]);
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
  });

  it.each(["upload", "download"])("keeps an ignored %s out of later runs and resumes after unignore", async direction => {
    const { vault, cloud, engine, db, settings } = await harness();
    const path = "note[1].md";
    if (direction === "upload") {
      vault.putFile(path, "local"); cloud.failUploadPath = `/Obsidian/${path}`;
    } else {
      await cloud.putFile(`/Obsidian/${path}`, "remote");
      vi.spyOn(cloud.downloader, "download").mockRejectedValue(new Error("network timeout"));
    }
    await expect(synchronize(engine)).rejects.toThrow(/sync tasks? failed/);
    const task = db.listFailedTasks().find(task => task.path === path)!;
    // The plugin persists this exact rule before clearing the displayed record.
    settings.filterRules = [...settings.filterRules, { id: "ignored-file:test", pattern: `/${path}`,
      enabled: true, action: "exclude", caseSensitive: false }];
    expect(engine.removeFailedTask(task.id)).toBe(true);
    cloud.failUploadPath = undefined;
    vi.restoreAllMocks();
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    vault.mkdir("other"); vault.putFile(`other/${path}`, "sibling");
    for (let run = 0; run < 2; run++) await synchronize(engine);
    expect(db.listPendingTasks().some(task => task.path === path)).toBe(false);
    expect(upload.mock.calls.some(([input]) => input.path === `/Obsidian/${path}`)).toBe(false);
    expect(download.mock.calls.some(([input]) => input.path === `/Obsidian/${path}`)).toBe(false);
    expect(cloud.text(`/Obsidian/other/${path}`)).toBe("sibling");
    if (direction === "upload") { expect(vault.text(path)).toBe("local"); expect(cloud.text(`/Obsidian/${path}`)).toBeUndefined(); }
    else { expect(vault.text(path)).toBeUndefined(); expect(cloud.text(`/Obsidian/${path}`)).toBe("remote"); }
    settings.filterRules = settings.filterRules.filter(rule => rule.id !== "ignored-file:test");
    await synchronize(engine);
    expect(vault.text(path)).toBe(direction === "upload" ? "local" : "remote");
    expect(cloud.text(`/Obsidian/${path}`)).toBe(direction === "upload" ? "local" : "remote");
  });

  it("preserves baseline and both copies of an ignored file across remote deletion", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.putFile("note.md", "base"); await synchronize(engine);
    const base = db.getBase("note.md");
    settings.filterRules = [...settings.filterRules, { id: "ignored-file:test", pattern: "/note.md",
      enabled: true, action: "exclude", caseSensitive: false }];
    cloud.remove("/Obsidian/note.md");
    await synchronize(engine);
    expect(vault.text("note.md")).toBe("base");
    expect(db.getBase("note.md")).toEqual(base);
    expect(db.listPendingTasks()).toEqual([]);
  });

  it("ignores 20,000 unrelated account nodes on first and subsequent scoped scans", async () => {
    const { vault, cloud, engine, db } = await harness();
    for (let i = 0; i < 20_000; i++) {
      cloud.entries.set(`/Unrelated/file${i}`, { nid: `outside${i}`, pid: "outside", path: `/Unrelated/file${i}`,
        isDir: false, version: 1, mtime: 1 });
    }
    cloud.mkdir("/Obsidian/notes");
    for (let i = 0; i < 100; i++) await cloud.putFile(`/Obsidian/notes/file${i}.md`, "note");
    await synchronize(engine);
    expect(vault.paths().filter(path => path.endsWith(".md"))).toHaveLength(100);
    expect(cloud.listPaths).toEqual(["/Obsidian/", "/Obsidian/notes/"]);
    expect(db.getRemoteNodes()).toHaveLength(101);
    const before = cloud.listPaths.length;
    await synchronize(engine);
    expect(cloud.listPaths).toHaveLength(before);
    cloud.version++; // An unrelated account change may invalidate the cheap version check.
    await synchronize(engine);
    expect(cloud.listPaths.slice(before)).toEqual(["/Obsidian/", "/Obsidian/notes/"]);
    expect(cloud.calls.some(method => method.startsWith("Incr."))).toBe(false);
    expect(db.getDiagnostics()).toMatchObject({ remoteNodes: 101, matchedNodes: 101 });
  });

  it("continues a local upload while unrelated directories change during every scoped list request", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("upload.md", "local upload");
    const call = cloud.api.call; let lists = 0;
    const api = vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === "File.getList") await cloud.putFile("/Elsewhere/changing.md", `change-${++lists}`);
      return call(method, input);
    });
    let listsAtUpload = 0;
    const upload = cloud.uploader.upload;
    const uploader = vi.spyOn(cloud.uploader, "upload").mockImplementation(async input => {
      listsAtUpload = lists;
      return upload(input);
    });

    await synchronize(engine);

    expect(listsAtUpload).toBe(2);
    // The last read verifies the target at dispatch and never publishes a new cursor.
    expect(cloud.listPaths).toEqual(["/Obsidian/", "/Obsidian/", "/Obsidian/"]);
    expect(cloud.text("/Obsidian/upload.md")).toBe("local upload");
    expect(db.getCursor("42:vault")).toMatchObject({ gsp: "exists:3", remoteVersion: 3, snapshotComplete: true });
    expect(db.getBase("upload.md")?.nid).toBeDefined(); expect(db.listPendingTasks()).toEqual([]);
    api.mockRestore(); uploader.mockRestore(); db.close();
  });

  it("preserves local files and baseline when an existing bound root disappears", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "keep"); await synchronize(engine);
    const base = db.getBase("note.md");
    const snapshot = db.getRemoteNodes();
    cloud.remove("/Obsidian");
    await expect(synchronize(engine)).rejects.toThrow("源文件不存在");
    expect(vault.text("note.md")).toBe("keep");
    expect(db.getBase("note.md")).toEqual(base);
    expect(db.getRemoteNodes()).toEqual(snapshot);
  });

  it("can create a new missing bound directory without enumerating account parents", async () => {
    const { vault, cloud, engine, settings } = await harness();
    settings.remoteRoot = "/New/Nested/"; vault.putFile("note.md", "new");
    await synchronize(engine);
    expect(cloud.text("/New/Nested/note.md")).toBe("new");
    // Both the missing-directory probe and the final write check stay in scope.
    expect(cloud.listPaths).toEqual(["/New/Nested/", "/New/Nested/"]);
    expect(cloud.calls.some(method => method.startsWith("Incr."))).toBe(false);
  });

  it("does not confirm a binding or transfer files if stopped while awaiting initial confirmation", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("local.md", "local");
    await cloud.putFile("/Obsidian/remote.md", "remote");
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    expect(await engine.synchronize(false, async tasks => {
      engine.cancel();
      return new Set(tasks.map(task => task.id));
    })).toBe(false);
    expect(db.isBindingConfirmed("42:vault")).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(vault.text("remote.md")).toBeUndefined();
  });

  it("recovers a persisted illegal task name by node identity after restart", async () => {
    const { vault, cloud, engine, settings, db } = await harness();
    const nid = await cloud.putFile("/Obsidian/bad:name.md", "content"); await synchronize(engine);
    db.enqueue({ id: "legacy", kind: "download", path: "placeholder.md", nid,
      payload: { remote: { nid, kind: "file", size: 7 } } });
    db.failTask("legacy", "ENAMETOOLONG");
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const raw = new SQL.Database(db.export());
    raw.run("UPDATE tasks SET path=$path WHERE id='legacy'", { $path: "bad:name.md" });
    const restored = new SyncDatabase(new SQL.Database(raw.export()));
    expect(restored.listFailedTasks()[0]?.path).toBe("bad:name.md");
    cloud.rename("/Obsidian/bad:name.md", "/Obsidian/fixed.md");
    const restarted = new SyncEngine(vault as never, restored, cloud.api as never, cloud.uploader as never, cloud.downloader as never,
      () => settings, "42:vault", () => undefined, undefined, undefined, async () => cloud.quota);
    expect(restarted.retryFailed()).toBe(1); await synchronize(restarted);
    expect(vault.text("fixed.md")).toBe("content");
    expect(restored.taskCounts()).toEqual({ queued: 0, failed: 0 });
  });

  it("does not let a deleted node's old retry overwrite its replacement or local original", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    const nid = await cloud.putFile("/Obsidian/note.md", "original"); await synchronize(engine);
    const base = db.getBase("note.md");
    db.enqueue({ id: "old", kind: "download", path: "note.md", nid, payload: { local: base, remote: base, base } });
    db.failTask("old", "文件名不合法");
    cloud.remove("/Obsidian/note.md"); await cloud.putFile("/Obsidian/note.md", "replacement");
    expect(engine.retryFailed()).toBe(1); await synchronize(engine);
    expect(vault.text("note.md")).toBe("original"); expect(cloud.text("/Obsidian/note.md")).toBe("replacement");
    expect(db.getBase("note.md")).toEqual(base);
    expect(statuses.at(-1)?.skippedFiles).toContainEqual(expect.objectContaining({ path: "note.md", reason: expect.stringContaining("不存在") }));
  });

  it("validates changed download metadata before moving a local conflict copy", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.putFile("note.md", "b"); await synchronize(engine);
    vault.putFile("note.md", "LL"); await cloud.putFile("/Obsidian/note.md", "RR");
    settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    const store = { download: vi.fn(), callJson: vi.fn() };
    const downloader = new DownloadMachine({ call: vi.fn().mockResolvedValue({
      http: "https://dl1.yunpan.360.cn/intf.php", fhash: "a".repeat(40), fsize: 50,
    }) }, () => store);
    const guarded = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never, downloader,
      () => settings, "42:vault", () => undefined, undefined, undefined, async () => cloud.quota);
    await synchronize(guarded);
    expect(vault.paths()).toEqual(["note.md"]); expect(vault.text("note.md")).toBe("LL");
    expect(cloud.text("/Obsidian/note.md")).toBe("RR");
    expect(db.unresolvedConflictCount()).toBe(0); expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
    expect(store.download).not.toHaveBeenCalled(); expect(store.callJson).not.toHaveBeenCalled();
  });

  it("excludes both directions before reading contents and resumes after expanding the range", async () => {
    const { vault, cloud, engine, settings, statuses, db } = await harness();
    settings.minFileSizeMB = 2 / FILE_SIZE_MB; settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    vault.putFile("too-small.md", "x"); vault.putFile("too-large.pdf", "12345");
    await cloud.putFile("/Obsidian/remote.pdf", "12345");
    vault.putFile("boundary.docx", "1234");
    const read = vi.spyOn(vault.adapter, "readBinary");
    await synchronize(engine);
    expect(read.mock.calls.map(call => call[0])).toEqual(["boundary.docx", "boundary.docx"]);
    expect(cloud.text("/Obsidian/too-large.pdf")).toBeUndefined();
    expect(vault.text("remote.pdf")).toBeUndefined();
    expect(db.listFailedTasks()).toEqual([]);
    expect(statuses.at(-1)?.skippedFiles).toHaveLength(3);
    expect(statuses.at(-1)?.skippedFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "too-small.md", source: "local", size: 1 }),
      expect.objectContaining({ path: "too-large.pdf", source: "local", size: 5 }),
      expect.objectContaining({ path: "remote.pdf", source: "remote", size: 5 }),
    ]));
    settings.minFileSizeMB = 0; settings.maxFileSizeMB = 30;
    await synchronize(engine);
    expect(vault.text("remote.pdf")).toBe("12345");
    expect(cloud.text("/Obsidian/too-large.pdf")).toBe("12345");
  });

  it.each(["local", "remote"])("retains an excluded %s file and baseline when the other side is missing", async side => {
    const { vault, cloud, engine, settings, db } = await harness();
    vault.putFile("large.pdf", "12345"); await synchronize(engine);
    const base = db.getBase("large.pdf");
    settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    if (side === "local") cloud.remove("/Obsidian/large.pdf"); else vault.delete("large.pdf");
    await synchronize(engine);
    expect(side === "local" ? vault.text("large.pdf") : cloud.text("/Obsidian/large.pdf")).toBe("12345");
    expect(db.getBase("large.pdf")).toEqual(base);
    expect(db.listPendingTasks()).toEqual([]);
  });

  it("protects a recursive cloud delete containing an excluded descendant", async () => {
    const { vault, cloud, engine, settings, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/large.pdf", "12345"); vault.putFile("folder/small.md", "x");
    await synchronize(engine);
    const base = db.getBase("folder/large.pdf");
    vault.delete("folder"); settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    await synchronize(engine);
    expect(cloud.text("/Obsidian/folder/large.pdf")).toBe("12345");
    expect(cloud.entries.get("/Obsidian/folder")?.isDir).toBe(true);
    expect(db.getBase("folder/large.pdf")).toEqual(base);
  });

  it("does not move an excluded descendant with a remotely renamed directory", async () => {
    const { vault, cloud, engine, settings, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/large.pdf", "12345"); await synchronize(engine);
    const base = db.getBase("folder/large.pdf");
    settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    cloud.rename("/Obsidian/folder", "/Obsidian/renamed");
    await synchronize(engine);
    expect(vault.text("folder/large.pdf")).toBe("12345");
    expect(vault.text("renamed/large.pdf")).toBeUndefined();
    expect(db.getBase("folder/large.pdf")).toEqual(base);
  });

  it("retires excluded historical queued work without turning it into a failure", async () => {
    const { vault, engine, db, settings, cloud } = await harness();
    vault.putFile("large.pdf", "12345"); settings.maxFileSizeMB = 4 / FILE_SIZE_MB;
    db.enqueue({ id: "old-upload", kind: "upload", path: "large.pdf", payload: { local: { kind: "file", size: 5 } } });
    await synchronize(engine);
    expect(db.listPendingTasks()).toEqual([]); expect(db.listFailedTasks()).toEqual([]);
    expect(cloud.text("/Obsidian/large.pdf")).toBeUndefined(); expect(vault.text("large.pdf")).toBe("12345");
  });

  it("skips a file that grows after confirmation and releases its running task", async () => {
    const { vault, cloud, engine, settings, db, statuses } = await harness();
    settings.maxFileSizeMB = 4 / FILE_SIZE_MB; vault.putFile("growing.md", "x");
    await engine.synchronize(false, async tasks => {
      vault.putFile("growing.md", "12345"); return new Set(tasks.map(task => task.id));
    });
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
    expect(cloud.text("/Obsidian/growing.md")).toBeUndefined();
    expect(statuses.at(-1)?.skippedFiles).toContainEqual(expect.objectContaining({ path: "growing.md" }));
  });

  it("automatically skips incompatible files without blocking the synchronization run", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    const bad = `${"文".repeat(86)}.md`;
    await cloud.putFile(`/Obsidian/${bad}`, "too long");
    await cloud.putFile("/Obsidian/normal.md", "normal");
    vault.putFile("local.md", "local");

    expect(await engine.synchronize(false, async tasks => new Set(tasks.map(task => task.id)))).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", failed: 0, message: "同步完成，已跳过 1 个文件" });
    expect(vault.text("normal.md")).toBe("normal");
    expect(cloud.text("/Obsidian/local.md")).toBe("local");
    expect(cloud.text(`/Obsidian/${bad}`)).toBe("too long");
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listFailedTasks()).toEqual([]);
  });

  it("keeps automatic skips visible for retry or permanent ignore", async () => {
    const { cloud, engine, statuses } = await harness();
    const bad = `${"文".repeat(86)}.md`;
    await cloud.putFile(`/Obsidian/${bad}`, "content");
    await synchronize(engine);
    expect(statuses.at(-1)?.skippedFiles).toContainEqual(expect.objectContaining({
      path: bad, canIgnore: true, source: "remote",
    }));
    expect(statuses.at(-1)?.pendingFiles).toEqual([]);
  });

  it("automatically skips an Android remote filename over 255 bytes while syncing other files", async () => {
    const { vault, cloud, engine, settings, db, statuses } = await harness();
    const bad = `${"文".repeat(86)}.md`;
    await cloud.putFile(`/Obsidian/${bad}`, "too long");
    await cloud.putFile("/Obsidian/normal.md", "normal");

    await synchronize(engine);

    expect(vault.text("normal.md")).toBe("normal");
    expect(vault.text(bad)).toBeUndefined();
    expect(cloud.text(`/Obsidian/${bad}`)).toBe("too long");
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listFailedTasks()).toEqual([]);
    expect(statuses.at(-1)?.message).toBe("同步完成，已跳过 1 个文件");
    expect(statuses.at(-1)?.skippedFiles).toContainEqual(expect.objectContaining({
      path: bad, canIgnore: true, source: "remote",
    }));
  });

  it("lists a skipped remote rename once while protecting its previous local path and baseline", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    const previous = `${"文".repeat(30)}.md`;
    const current = `${"文".repeat(86)}.md`;
    await cloud.putFile(`/Obsidian/${previous}`, "content");
    await synchronize(engine);
    const base = db.getBase(previous);
    cloud.rename(`/Obsidian/${previous}`, `/Obsidian/${current}`);
    await cloud.putFile("/Obsidian/normal.md", "normal");

    for (let run = 0; run < 2; run++) {
      await synchronize(engine);
      expect(statuses.at(-1)?.message).toBe("同步完成，已跳过 1 个文件");
      expect(statuses.at(-1)?.skippedFiles).toEqual([
        expect.objectContaining({ path: current, canIgnore: true, source: "remote" }),
      ]);
      expect(vault.text(previous)).toBe("content");
      expect(vault.text(current)).toBeUndefined();
      expect(vault.text("normal.md")).toBe("normal");
      expect(cloud.text(`/Obsidian/${current}`)).toBe("content");
      expect(cloud.text(`/Obsidian/${previous}`)).toBeUndefined();
      expect(db.getBase(previous)).toEqual(base);
      expect(db.listPendingTasks()).toEqual([]);
      expect(db.listFailedTasks()).toEqual([]);
    }

    cloud.rename(`/Obsidian/${current}`, "/Obsidian/fixed.md");
    await synchronize(engine);
    expect(statuses.at(-1)?.skippedFiles).toEqual([]);
    expect(vault.text("fixed.md")).toBe("content");
    expect(vault.text(previous)).toBeUndefined();
    expect(db.getBase(previous)).toBeUndefined();
    expect(db.getBase("fixed.md")?.nid).toBe(base?.nid);
  });

  it("protects an Android remote directory over 255 bytes together with its descendants", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    const directory = "文".repeat(86);
    await cloud.api.call("File.mkdir", { fname: `/Obsidian/${directory}/` });
    await cloud.putFile(`/Obsidian/${directory}/child.md`, "child");

    await synchronize(engine);

    expect(vault.paths()).toEqual([]);
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listFailedTasks()).toEqual([]);
    expect(statuses.at(-1)?.skippedFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: directory, canIgnore: true }),
    ]));
  });

  it.each(["bad:name.pdf", "CON.pdf", "a".repeat(256), "emoji😀.md"])("refreshes scan-only errors after remotely renaming %s", async bad => {
    const { vault, cloud, engine, statuses } = await harness();
    const nid = await cloud.putFile(`/Obsidian/${bad}`, "content");
    await synchronize(engine);
    const failure = statuses.at(-1)?.fileFailures?.[0];
    expect(failure).toMatchObject({ nid, source: "remote" });
    expect(vault.paths()).toEqual([]);
    const oldVersion = cloud.version;
    cloud.rename(`/Obsidian/${bad}`, "/Obsidian/fixed.pdf");
    cloud.version = oldVersion; // Proves retry bypasses the unchanged-version fast path.
    expect(engine.retryTask(failure!.id!)).toBe(true);
    const start = cloud.calls.length;
    await synchronize(engine);
    expect(cloud.calls.slice(start)).toContain("File.getList");
    expect(vault.text("fixed.pdf")).toBe("content");
    expect(statuses.at(-1)?.fileFailures).toEqual([]);
  });

  it("protects baseline identity under an invalid parent and retries after the parent is fixed", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base"); await synchronize(engine);
    const base = db.getBase("folder/note.md");
    cloud.rename("/Obsidian/folder", "/Obsidian/bad:folder");
    await synchronize(engine);
    expect(vault.text("folder/note.md")).toBe("base");
    expect(db.getBase("folder/note.md")).toEqual(base);
    cloud.rename("/Obsidian/bad:folder", "/Obsidian/fixed");
    expect(engine.retryFailed()).toBeGreaterThan(0);
    await synchronize(engine);
    expect(vault.text("fixed/note.md")).toBe("base");
    expect(statuses.at(-1)?.fileFailures).toEqual([]);
  });

  it("keeps scan failures actionable if retry metadata refresh fails", async () => {
    const { cloud, engine, statuses } = await harness();
    await cloud.putFile("/Obsidian/bad:name.md", "x"); await synchronize(engine);
    expect(engine.retryFailed()).toBe(1);
    const call = cloud.api.call;
    vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === "File.getList") throw new Error("network unavailable");
      return call(method, input);
    });
    await expect(synchronize(engine)).rejects.toThrow("network unavailable");
    expect(statuses.at(-1)?.fileFailures).toHaveLength(1);
    expect(engine.retryFailed()).toBe(1);
  });

  it("preflights before any file operations, preserves pending tasks and resumes after expansion", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("new.md", "12345");
    cloud.quota.availableBytes = 4;
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "capacity", remainingBytes: 4, requiredBytes: 5 });
    expect(cloud.paths()).toEqual([]);
    expect(cloud.calls.filter(method => method.startsWith("File.") && method !== "File.getList")).toEqual([]);
    expect(db.getLastSuccessfulSync()).toBeUndefined();
    expect(db.listPendingTasks()).toHaveLength(1);
    expect(db.listFailedTasks()).toHaveLength(0);
    cloud.quota.availableBytes = 5;
    await synchronize(engine);
    expect(cloud.text("/Obsidian/new.md")).toBe("12345");
  });

  it("refreshes membership for every run and blocks downloads, deletes and repair when expired", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.putFile("note.md", "base"); await synchronize(engine);
    await vault.trash(vault.getFileByPath("note.md")!);
    await cloud.putFile("/Obsidian/remote.md", "download");
    cloud.quota = { isVip: false, expiresAt: Date.now() - 1, availableBytes: 100 };
    const before = cloud.paths(); const callCount = cloud.calls.length;
    await expect(engine.synchronize(true)).rejects.toMatchObject({ kind: "membership" });
    expect(cloud.calls.slice(callCount)).toEqual([]);
    expect(cloud.paths()).toEqual(before); expect(vault.paths()).toEqual([]);
    expect(statuses.at(-1)?.restriction?.kind).toBe("membership");
    cloud.quota = { isVip: true, availableBytes: 100 };
    await synchronize(engine);
    expect(vault.text("remote.md")).toBe("download");
    expect(db.listPendingTasks()).toEqual([]);
  });

  it("checks only confirmed uploads, retains all tasks if blocked, and allows pure downloads without quota", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("small", "12"); vault.putFile("large", "123456789");
    cloud.quota.availableBytes = 1;
    const chooseSmall = async (tasks: readonly import("../src/storage/database.js").SyncTask[]) => new Set(tasks.filter(t => t.path === "small").map(t => t.id));
    await expect(engine.synchronize(false, chooseSmall)).rejects.toMatchObject({ kind: "capacity", requiredBytes: 2 });
    expect(db.listPendingTasks().map(t => t.path).sort()).toEqual(["large", "small"]);
    expect(engine.needsInitialConfirmation()).toBe(true);
    cloud.quota.availableBytes = 2;
    await engine.synchronize(false, chooseSmall);
    expect(cloud.paths()).toEqual(["small"]);

    const other = await harness();
    other.cloud.quota = { isVip: false };
    await other.cloud.putFile("/Obsidian/download", "data");
    await synchronize(other.engine);
    expect(other.vault.text("download")).toBe("data");
  });

  it("uses current retry sizes, counts growth only and continues when quota metadata is missing", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note", "base"); await synchronize(engine);
    vault.putFile("note", "12345"); cloud.quota.availableBytes = 0;
    await expect(synchronize(engine)).rejects.toMatchObject({ requiredBytes: 1 });
    const pending = db.listPendingTasks().find(t => t.kind === "upload")!;
    db.failTask(pending.id, "retry", 0);
    vault.putFile("note", "12345678"); cloud.quota.availableBytes = 3;
    await expect(synchronize(engine)).rejects.toMatchObject({ requiredBytes: 4 });
    expect(db.listPendingTasks().filter(t => t.kind === "upload")).toHaveLength(1);
    expect(cloud.text("/Obsidian/note")).toBe("base");
    cloud.quota.availableBytes = 4; await synchronize(engine);
    vault.putFile("note", "1"); cloud.quota = { isVip: true };
    await expect(synchronize(engine)).resolves.toBeUndefined();
    expect(cloud.text("/Obsidian/note")).toBe("1");
  });

  it("does not guess an overwrite size when the remote index omits file metadata", async () => {
    const { vault, cloud, engine, statuses, db } = await harness();
    vault.putFile("note", "base"); await synchronize(engine);
    const base = db.getBase("note");
    vault.putFile("note", "growth"); cloud.omitFileSizes = true;
    const callCount = cloud.calls.length;
    await expect(engine.synchronize(true)).resolves.toBe(true);
    expect(cloud.calls.slice(callCount).filter(c => c.startsWith("File.") && c !== "File.getList")).toEqual([]);
    expect(cloud.text("/Obsidian/note")).toBe("base");
    expect(vault.text("note")).toBe("growth");
    expect(db.getBase("note")).toEqual(base);
    expect(statuses.at(-1)?.skippedFiles).toContainEqual(expect.objectContaining({ path: "note" }));
  });

  it("budgets a conflict copy once before preserving it", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    vault.putFile("note.md", "local"); await cloud.putFile("/Obsidian/note.md", "remote");
    cloud.quota.availableBytes = 4;
    await expect(synchronize(engine)).rejects.toMatchObject({ requiredBytes: 5 });
    expect(vault.text("note.md")).toBe("local");
    cloud.quota.availableBytes = 5; await synchronize(engine);
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it("replaces an obsolete upload retry with conflict work without double counting its bytes", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note", "base"); await synchronize(engine);
    vault.putFile("note", "local-data"); cloud.quota.availableBytes = 0;
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "capacity" });
    await cloud.putFile("/Obsidian/note", "remote"); cloud.quota.availableBytes = 9;
    await expect(synchronize(engine)).rejects.toMatchObject({ requiredBytes: 10 });
    cloud.quota.availableBytes = 10; await synchronize(engine);
    expect(cloud.paths()).toEqual(vault.paths());
    expect(vault.text("note")).toBe("remote");
  });

  it.each([true, false])("preflights file/directory conflicts and preserves the complete local version (localDirectory=%s)", async localDirectory => {
    const { vault, cloud, engine } = await harness();
    if (localDirectory) { vault.mkdir("same"); vault.putFile("same/child", "child"); await cloud.putFile("/Obsidian/same", "remote"); }
    else { vault.putFile("same", "local"); cloud.mkdir("/Obsidian/same"); await cloud.putFile("/Obsidian/same/child", "remote"); }
    cloud.quota.availableBytes = 4;
    await expect(synchronize(engine)).rejects.toMatchObject({ requiredBytes: 5 });
    cloud.quota.availableBytes = 5;
    await synchronize(engine);
    expect(cloud.paths()).toEqual(vault.paths());
    const protectedPath = vault.paths().find(path => path.startsWith("same (冲突文件") && !path.includes("/"))!;
    expect(vault.text(localDirectory ? `${protectedPath}/child` : protectedPath)).toBe(localDirectory ? "child" : "local");
    expect(vault.text(localDirectory ? "same" : "same/child")).toBe("remote");
  });

  it("counts the entire protected directory before performing a divergent rename", async () => {
    const { vault, cloud, engine } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base");
    cloud.mkdir("/Obsidian/folder"); await cloud.putFile("/Obsidian/folder/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getAbstractFileByPath("folder")!, "local-folder");
    engine.recordRename("folder", "local-folder");
    vault.putFile("local-folder/new.md", "new");
    cloud.rename("/Obsidian/folder", "/Obsidian/remote-folder");
    cloud.quota.availableBytes = 6;
    const beforeLocal = vault.paths(); const beforeRemote = cloud.paths();
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "capacity", requiredBytes: 7 });
    expect(vault.paths()).toEqual(beforeLocal);
    expect(cloud.paths()).toEqual(beforeRemote);
    cloud.quota.availableBytes = 7;
    await synchronize(engine);
    expect(cloud.paths()).toEqual(vault.paths());
  });
  it("applies a remote case-only rename on a case-sensitive vault without leaving the old name", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("Note.md", "base");
    await synchronize(engine);
    cloud.rename("/Obsidian/Note.md", "/Obsidian/note.md");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["note.md"]);
    expect(cloud.paths()).toEqual(["note.md"]);
    await synchronize(engine);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(vault.paths()).toEqual(["note.md"]);
  });

  it.each([`${"长".repeat(84)}.md`, `${"é".repeat(126)}.md`])("downloads and replaces a file at the 255-byte segment limit (%s)", async name => {
    const { vault, cloud, engine, db } = await harness();
    expect(encoder.encode(name)).toHaveLength(255);
    await cloud.putFile(`/Obsidian/${name}`, "long name");
    await synchronize(engine);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(vault.text(name)).toBe("long name");
    await cloud.putFile(`/Obsidian/${name}`, "updated long name");
    await synchronize(engine);
    expect(vault.text(name)).toBe("updated long name");
    expect(vault.paths()).toEqual([name]);
    expect(db.listFailedTasks()).toEqual([]);
  });

  it.each([true, false])("re-includes a subfolder in both directions with caseSensitive=%s", async caseSensitive => {
    const { vault, cloud, engine, settings } = await harness();
    settings.filterRules = [...settings.filterRules,
      { id: "t-ex", enabled: true, action: "exclude", pattern: "私密/**", caseSensitive: false },
      { id: "t-in", enabled: true, action: "include", pattern: "私密/保留/**", caseSensitive }];
    vault.mkdir("私密"); vault.mkdir("私密/保留");
    vault.putFile("私密/日记.md", "private"); vault.putFile("私密/保留/可同步.md", "keep");
    cloud.mkdir("/Obsidian/私密"); cloud.mkdir("/Obsidian/私密/保留");
    await cloud.putFile("/Obsidian/私密/保留/云端.md", "from cloud");
    await cloud.putFile("/Obsidian/私密/云端私密.md", "remote private");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/私密/保留/可同步.md")).toBe("keep");
    expect(cloud.text("/Obsidian/私密/日记.md")).toBeUndefined();
    expect(vault.text("私密/保留/云端.md")).toBe("from cloud");
    expect(vault.text("私密/云端私密.md")).toBeUndefined();
    expect(cloud.text("/Obsidian/私密/云端私密.md")).toBe("remote private");
    // Second round: the re-included folder is now in the sync baseline and must still not prune its children.
    vault.putFile("私密/保留/第二轮.md", "round two");
    await cloud.putFile("/Obsidian/私密/保留/云端第二轮.md", "cloud round two");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/私密/保留/第二轮.md")).toBe("round two");
    expect(vault.text("私密/保留/云端第二轮.md")).toBe("cloud round two");
  });

  it("does not get stuck when the vault cache mtime differs slightly from the filesystem", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("photo.png", "pixels");
    const stat = vault.adapter.stat;
    // Obsidian mobile can cache an mtime a few milliseconds off from what the filesystem reports.
    vault.adapter.stat = async (path) => { const value = await stat(path); return value?.type === "file" ? { ...value, mtime: value.mtime + 4 } : value; };
    await synchronize(engine);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(cloud.text("/Obsidian/photo.png")).toBe("pixels");
  });

  it.each(["mtime", "edit", "missing"])("rechecks just the file that changed during a mobile scan (%s)", async race => {
    const { vault, cloud, engine, statuses } = await harness();
    vault.putFile("busy.md", "first");
    vault.putFile("steady.md", "safe");
    const original = vault.adapter.readBinary;
    const stat = vault.adapter.stat;
    let busyReads = 0, steadyReads = 0;
    let shifted = false;
    vault.adapter.stat = async path => {
      const entry = await stat(path);
      if (path === "busy.md" && entry && shifted) return { ...entry, mtime: entry.mtime + 1 };
      return entry;
    };
    vault.adapter.readBinary = async path => {
      if (path === "steady.md") steadyReads++;
      const bytes = await original(path);
      if (path === "busy.md" && ++busyReads === 1) {
        if (race === "edit") vault.putFile(path, "later"); // identical length
        if (race === "mtime") shifted = true;
        if (race === "missing") throw Object.assign(new Error("file replaced"), { code: "ENOENT" });
      }
      return bytes;
    };
    await synchronize(engine);
    expect(cloud.text("/Obsidian/busy.md")).toBe(race === "edit" ? "later" : "first");
    expect(busyReads).toBe(3); // initial read, stable retry, upload
    expect(steadyReads).toBe(2);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", failed: 0 });
  });

  it.each(["editing", "removed"])("protects an unstable file and its baseline while other files sync (%s)", async race => {
    const { vault, cloud, engine, db, statuses } = await harness();
    vault.putFile("busy.md", "base");
    await synchronize(engine);
    const base = db.getBase("busy.md");
    engine.invalidateLocal("busy.md"); // Vault modify/delete notification starts a fresh scan.
    const read = vault.adapter.readBinary;
    let attempts = 0;
    vault.adapter.readBinary = async path => {
      const bytes = await read(path);
      if (path === "busy.md") {
        attempts++;
        if (race === "editing") vault.putFile(path, "edit-" + attempts);
        else vault.delete(path);
      }
      return bytes;
    };
    await cloud.putFile("/Obsidian/new.md", "unrelated");
    await synchronize(engine);
    expect(attempts).toBe(race === "editing" ? 3 : 1);
    expect(vault.text("new.md")).toBe("unrelated");
    expect(vault.text("busy.md")).toBe(race === "editing" ? "edit-3" : undefined);
    expect(cloud.text("/Obsidian/busy.md")).toBe("base");
    expect(db.getBase("busy.md")).toEqual(base);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", message: "同步完成，已跳过 1 个文件",
      skippedFiles: [expect.objectContaining({ path: "busy.md", reason: expect.stringContaining("变化") })] });
    vault.adapter.readBinary = read;
    vault.putFile("busy.md", "stable");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/busy.md")).toBe("stable");
  });

  it("does not treat an unreadable local file as an editor race", async () => {
    const { vault, engine } = await harness();
    vault.putFile("busy.md", "base");
    const read = vi.spyOn(vault.adapter, "readBinary").mockRejectedValue(new Error("EACCES"));
    await expect(synchronize(engine)).rejects.toThrow("EACCES");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("protects a local edit made while confirming a pending cloud deletion", async () => {
    const { vault, engine, db, cloud } = await harness();
    vault.putFile("keep.md", "base");
    await synchronize(engine);
    cloud.remove("/Obsidian/keep.md");
    let first = true;
    await engine.synchronize(false, async tasks => {
      if (first) { first = false; vault.putFile("keep.md", "edit"); }
      return new Set(tasks.map(task => task.id));
    });
    const conflict = db.listUnresolvedConflicts()[0];
    expect(conflict?.originalPath).toBe("keep.md");
    expect(vault.text(conflict!.conflictPath)).toBe("edit");
    expect(cloud.text("/Obsidian/" + conflict!.conflictPath)).toBe("edit");
  });

  it("bounds replans when an editor keeps changing a target during download", async () => {
    const { vault, engine, db, cloud, statuses, settings } = await harness();
    settings.conflictStrategy = "remote-wins";
    vault.putFile("busy.md", "base");
    await synchronize(engine);
    const baseline = db.getBase("busy.md");
    await cloud.putFile("/Obsidian/busy.md", "remote");
    await cloud.putFile("/Obsidian/other.md", "unrelated");
    const download = cloud.downloader.download;
    let changes = 0;
    cloud.downloader.download = async input => {
      if (input.path.endsWith("/busy.md")) vault.putFile("busy.md", "editing" + ++changes);
      return download(input);
    };
    statuses.length = 0;
    await synchronize(engine);
    expect(changes).toBe(2);
    expect(vault.text("busy.md")).toBe("editing2");
    expect(vault.text("other.md")).toBe("unrelated");
    expect(cloud.text("/Obsidian/busy.md")).toBe("remote");
    expect(db.getBase("busy.md")).toEqual(baseline);
    expect(db.listPendingTasks()).toEqual([]);
    expect(statuses.filter(status => status.phase === "idle")).toHaveLength(1);
    expect(statuses.at(-1)?.message).toBe("同步完成，已跳过 1 个文件");
  });

  it("does not discard another failure or announce a successful pass on a concurrent local edit", async () => {
    const { vault, engine, db, cloud, statuses } = await harness();
    vault.putFile("fail.md", "pending");
    cloud.failUploadPath = "/Obsidian/fail.md";
    await cloud.putFile("/Obsidian/download.md", "remote");
    const download = cloud.downloader.download;
    let edited = false;
    cloud.downloader.download = async input => {
      if (!edited) { edited = true; vault.putFile("download.md", "local"); }
      return download(input);
    };
    const upload = vi.spyOn(cloud.uploader, "upload");
    await expect(synchronize(engine)).rejects.toThrow(/task.*failed/);
    expect(statuses.some(status => status.phase === "idle")).toBe(false);
    expect(db.getLastSuccessfulSync()).toBeUndefined();
    expect(upload.mock.calls.filter(([input]) => input.path.endsWith("/fail.md"))).toHaveLength(1);
    expect(db.listFailedTasks().map(task => task.path)).toEqual(["fail.md"]);
    expect(vault.text("download.md")).toBe("remote");
    expect(vault.text(db.listUnresolvedConflicts()[0]!.conflictPath)).toBe("local");
  });

  it("renames a local directory remotely using directory paths", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getAbstractFileByPath("folder")!, "renamed");
    engine.recordRename("folder", "renamed");
    vault.putFile("after.md", "written after the rename");
    await synchronize(engine);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(cloud.text("/Obsidian/renamed/note.md")).toBe("base");
    expect(cloud.text("/Obsidian/after.md")).toBe("written after the rename");
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it("moves a local directory into another directory remotely", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base"); vault.mkdir("archive");
    await synchronize(engine);
    await vault.rename(vault.getAbstractFileByPath("folder")!, "archive/folder-2026");
    engine.recordRename("folder", "archive/folder-2026");
    await synchronize(engine);
    expect(db.listPendingTasks()).toHaveLength(0);
    expect(cloud.text("/Obsidian/archive/folder-2026/note.md")).toBe("base");
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it.each(["move", "rename"])("recovers a failed directory %s without clearing tasks and then uploads new files", async failure => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base");
    await synchronize(engine);
    vault.mkdir("archive"); vault.mkdir("archive/2026");
    await vault.rename(vault.getAbstractFileByPath("folder")!, "archive/2026/renamed");
    engine.recordRename("folder", "archive/2026/renamed");
    const call = cloud.api.call.bind(cloud.api);
    const api = vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === (failure === "move" ? "File.move" : "File.rename")) throw new Error("network temporarily unavailable");
      return call(method, input);
    });
    await expect(synchronize(engine)).rejects.toThrow();
    const failed = db.listFailedTasks();
    expect(failed).toHaveLength(1);
    expect(vault.text("archive/2026/renamed/note.md")).toBe("base");
    api.mockRestore();
    vault.putFile("after.md", "after failure");
    await engine.synchronize(true, async tasks => new Set(tasks.map(task => task.id)));
    expect(db.listFailedTasks()).toEqual([]);
    expect(db.listPendingTasks()).toEqual([]);
    expect(cloud.text("/Obsidian/archive/2026/renamed/note.md")).toBe("base");
    expect(cloud.text("/Obsidian/after.md")).toBe("after failure");
    expect(cloud.paths()).toEqual(vault.paths());
  });

  it("preserves a whole directory tree when both sides rename it differently", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("folder/note.md", "base");
    cloud.mkdir("/Obsidian/folder"); await cloud.putFile("/Obsidian/folder/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getAbstractFileByPath("folder")!, "local-folder");
    engine.recordRename("folder", "local-folder");
    vault.putFile("local-folder/new.md", "new local child");
    cloud.rename("/Obsidian/folder", "/Obsidian/remote-folder");
    await synchronize(engine);
    const conflict = vault.paths().find(p => p.startsWith("local-folder (冲突文件夹-") && !p.includes("/"))!;
    expect(conflict).toBeDefined();
    expect(vault.text(`${conflict}/note.md`)).toBe("base");
    expect(vault.text(`${conflict}/new.md`)).toBe("new local child");
    expect(vault.text("remote-folder/note.md")).toBe("base");
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it.each([false, true])("keeps descendant rename events inside the directory conflict (children first: %s)", async (childrenFirst) => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("mac"); vault.mkdir("mac/nested");
    vault.putFile("mac/流程.pdf", "pdf"); vault.putFile("mac/nested/note.md", "base");
    cloud.mkdir("/Obsidian/mac"); cloud.mkdir("/Obsidian/mac/nested");
    await cloud.putFile("/Obsidian/mac/流程.pdf", "pdf"); await cloud.putFile("/Obsidian/mac/nested/note.md", "base");
    await synchronize(engine);
    vault.childRenameEventsFirst = childrenFirst;
    vault.onRename = (source, destination) => engine.recordRename(source, destination);
    await vault.rename(vault.getAbstractFileByPath("mac")!, "mac-11");
    cloud.rename("/Obsidian/mac", "/Obsidian/mac-yun");
    await synchronize(engine);
    const copy = vault.paths().find(p => p.startsWith("mac-11 (冲突文件夹-") && !p.includes("/"))!;
    expect(copy).toBeDefined();
    expect(vault.text(`${copy}/流程.pdf`)).toBe("pdf");
    expect(vault.text(`${copy}/nested/note.md`)).toBe("base");
    expect(vault.text("mac-yun/流程.pdf")).toBe("pdf");
    expect(vault.text("mac-yun/nested/note.md")).toBe("base");
    expect(db.listPendingTasks()).toEqual([]);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(engine);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
    expect(db.listPendingTasks()).toEqual([]);
  });

  it.each(["before", "after"])("preserves a child renamed %s its divergent parent rename", async timing => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("mac"); vault.putFile("mac/note.md", "local");
    await synchronize(engine);
    vault.onRename = (source, destination) => engine.recordRename(source, destination);
    if (timing === "before") await vault.rename(vault.getFileByPath("mac/note.md")!, "mac/local.md");
    await vault.rename(vault.getAbstractFileByPath("mac")!, "mac-11");
    if (timing === "after") await vault.rename(vault.getFileByPath("mac-11/note.md")!, "mac-11/local.md");
    cloud.rename("/Obsidian/mac", "/Obsidian/mac-yun");
    await synchronize(engine);
    const copy = db.listUnresolvedConflicts()[0]!.conflictPath;
    expect(vault.text(`${copy}/local.md`)).toBe("local");
    expect(vault.text("mac-yun/note.md")).toBe("local");
    expect(cloud.paths()).toEqual(vault.paths());
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
    expect(db.listPendingTasks()).toEqual([]);
  });

  it.each(["before-preserve", "after-preserve"])("replans deleted children after a directory conflict is interrupted %s", async phase => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.mkdir("mac"); vault.putFile("mac/keep.md", "keep"); vault.putFile("mac/remove.md", "remove");
    await synchronize(engine);
    vault.onRename = (source, destination) => engine.recordRename(source, destination);
    await vault.rename(vault.getAbstractFileByPath("mac")!, "mac-11");
    cloud.rename("/Obsidian/mac", "/Obsidian/mac-yun");
    let copy = "";
    if (phase === "after-preserve") vault.afterRename = (_source, destination) => {
      if (destination.includes("(冲突文件")) { vault.afterRename = undefined; engine.cancel(); throw new Error("shutdown"); }
    };
    await engine.synchronize(false, async tasks => {
      copy = (tasks.find(task => task.kind === "local-rename")!.payload as { conflictPath: string }).conflictPath;
      return phase === "before-preserve" ? undefined : new Set(tasks.map(task => task.id));
    });
    vault.delete(`${phase === "before-preserve" ? "mac-11" : copy}/remove.md`);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recoverInterruptedTasks(); reopened.makeRetryTasksRunnable();
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined, undefined, undefined, async () => cloud.quota);
    vault.onRename = (source, destination) => restarted.recordRename(source, destination);
    cloud.quota.availableBytes = 4;
    await restarted.synchronize(true, async tasks => new Set(tasks.map(task => task.id)));
    expect(vault.text(`${copy}/keep.md`)).toBe("keep");
    expect(vault.text(`${copy}/remove.md`)).toBeUndefined();
    expect(vault.text("mac-yun/remove.md")).toBe("remove");
    expect(cloud.paths()).toEqual(vault.paths());
    expect(reopened.listPendingTasks()).toEqual([]);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
    await synchronize(restarted);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
  });

  it.each([false, true])("retires legacy failed child conflicts after the parent was preserved (copy deleted: %s)", async removeCopy => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.mkdir("mac"); vault.putFile("mac/keep.md", "keep"); vault.putFile("mac/remove.md", "remove");
    await synchronize(engine);
    const childBase = db.getBase("mac/keep.md")!;
    await vault.rename(vault.getAbstractFileByPath("mac")!, "mac-11");
    engine.recordRename("mac", "mac-11");
    cloud.rename("/Obsidian/mac", "/Obsidian/mac-yun");
    let parentId = "", copy = "";
    await engine.synchronize(false, async tasks => {
      const parent = tasks.find(task => task.kind === "local-rename")!;
      parentId = parent.id; copy = (parent.payload as { conflictPath: string }).conflictPath;
      return undefined;
    });
    // State left by the old executor: parent done, failed child rename, stale derived upload.
    await vault.rename(vault.getAbstractFileByPath("mac-11")!, copy);
    db.completeTask(parentId); db.recordConflict("mac-yun", copy);
    db.deleteBaseTree("mac");
    db.enqueue({ id: "legacy-child", kind: "local-rename", path: `${copy}/keep.md`, nid: childBase.nid,
      payload: { destination: "mac-yun/keep.md", basePath: "mac/keep.md", local: childBase, remote: childBase,
        conflict: true, conflictPath: "mac-11/keep (conflict-old).md" } });
    db.failTask("legacy-child", "ENOENT: rename into missing mac-11");
    vault.delete(removeCopy ? copy : `${copy}/remove.md`);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recoverInterruptedTasks(); reopened.makeRetryTasksRunnable();
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined, undefined, undefined, async () => cloud.quota);
    cloud.quota.availableBytes = removeCopy ? 0 : 4;
    await restarted.synchronize(true, async tasks => new Set(tasks.map(task => task.id)));
    expect(vault.text("mac-yun/keep.md")).toBe("keep");
    expect(vault.text("mac-yun/remove.md")).toBe("remove");
    expect(vault.text(`${copy}/keep.md`)).toBe(removeCopy ? undefined : "keep");
    expect(vault.text(`${copy}/remove.md`)).toBeUndefined();
    expect(cloud.paths()).toEqual(vault.paths());
    expect(reopened.listPendingTasks()).toEqual([]);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
    await synchronize(restarted);
    expect(reopened.listPendingTasks()).toEqual([]);
  });

  it("recovers after shutdown between protecting the local file and recording its conflict", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md");
    engine.recordRename("note.md", "local.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/remote.md");
    vault.afterRename = (_source, destination) => {
      if (destination.includes("(冲突文件")) { vault.afterRename = undefined; engine.cancel(); throw new Error("simulated shutdown"); }
    };
    await synchronize(engine);
    expect(db.listPendingTasks().some(task => task.state === "queued" && task.attempt === 0)).toBe(true);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    reopened.recoverInterruptedTasks(); reopened.makeRetryTasksRunnable();
    const restarted = new SyncEngine(vault as never, reopened, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => undefined);
    await synchronize(restarted);
    expect(vault.paths().filter(p => p.includes("(冲突文件"))).toHaveLength(1);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
    expect(vault.text("remote.md")).toBe("base");
    expect(cloud.paths()).toEqual(vault.paths());
    await synchronize(restarted);
    expect(reopened.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("refreshes once when the remote source changes after indexing", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md");
    engine.recordRename("note.md", "local.md");
    cloud.beforeRename = () => { cloud.beforeRename = undefined; cloud.rename("/Obsidian/note.md", "/Obsidian/remote.md"); };
    await synchronize(engine);
    expect(vault.text("remote.md")).toBe("base");
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
    expect(cloud.calls.filter(c => c === "File.rename")).toHaveLength(1);
  });

  it("does not swallow permission errors or rename a replacement object", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); const nid = await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md"); engine.recordRename("note.md", "local.md");
    cloud.renameError = "permission denied";
    await expect(synchronize(engine)).rejects.toThrow("permission denied");
    expect(cloud.entries.get("/Obsidian/note.md")?.nid).toBe(nid);
    cloud.renameError = undefined;
    cloud.remove("/Obsidian/note.md"); await cloud.putFile("/Obsidian/note.md", "replacement");
    await expect(synchronize(engine)).rejects.toThrow("云端原路径已被其他对象占用");
    expect(cloud.text("/Obsidian/note.md")).toBe("replacement");
    expect(vault.text("local.md")).toBe("base");
  });

  it("does not overwrite an occupied local destination in a divergent rename", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md"); engine.recordRename("note.md", "local.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/remote.md");
    vault.putFile("remote.md", "unrelated local file");
    await expect(synchronize(engine)).rejects.toThrow("destination already exists");
    expect(vault.text("remote.md")).toBe("unrelated local file");
    expect(vault.text("local.md")).toBe("base");
  });

  it("preserves a file-directory replacement even when both sides choose the same name", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "same.md"); engine.recordRename("note.md", "same.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/same.md");
    vault.delete("same.md"); vault.mkdir("same.md");
    vault.putFile("same.md/nested.md", "local tree");
    await synchronize(engine);
    const copy = vault.paths().find(path => path.includes("(冲突文件") && !path.includes("/"))!;
    expect(vault.getAbstractFileByPath(copy)).toBeInstanceOf(TFolder);
    expect(copy).toMatch(/^same\.md \(冲突文件夹-/);
    expect(vault.text(`${copy}/nested.md`)).toBe("local tree");
    expect(vault.text("same.md")).toBe("base");
    expect(cloud.text(`/Obsidian/${copy}/nested.md`)).toBe("local tree");
    await synchronize(engine);
    expect(vault.paths().filter(path => path.includes("(冲突文件") && !path.includes("/"))).toHaveLength(1);
  });

  it("keeps known identity when a content upload does not return nid", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base"); const nid = await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    cloud.omitUploadNid = true;
    vault.putFile("note.md", "edit"); await synchronize(engine);
    expect(db.getBase("note.md")?.nid).toBe(nid);
  });

  it("still compares content after equal rename targets", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "same.md"); engine.recordRename("note.md", "same.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/same.md");
    vault.putFile("same.md", "local edit"); await cloud.putFile("/Obsidian/same.md", "remote edit");
    await synchronize(engine);
    const conflict = vault.paths().find(p => p.includes("(冲突文件"))!;
    expect(vault.text(conflict)).toBe("local edit");
    expect(vault.text("same.md")).toBe("remote edit");
  });

  it("preserves identity on a local move and resolves a divergent remote move", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base"); const nid = await cloud.putFile("/Obsidian/note.md", "base");
    vault.mkdir("local"); cloud.mkdir("/Obsidian/remote");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local/note.md"); engine.recordRename("note.md", "local/note.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/remote/note.md");
    await synchronize(engine);
    expect(cloud.entries.get("/Obsidian/remote/note.md")?.nid).toBe(nid);
    expect(vault.text("remote/note.md")).toBe("base");
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("preserves identity when consecutive renames also change directory and basename", async () => {
    const { vault, cloud, engine } = await harness();
    vault.mkdir("folder"); vault.putFile("note.md", "base");
    const nid = await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "middle.md"); engine.recordRename("note.md", "middle.md");
    await vault.rename(vault.getFileByPath("middle.md")!, "folder/final.md"); engine.recordRename("middle.md", "folder/final.md");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["folder", "folder/final.md"]);
    expect(cloud.entries.get("/Obsidian/folder/final.md")?.nid).toBe(nid);
  });

  it("retries only the rename step after a partially completed move", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("folder"); vault.putFile("note.md", "base");
    const nid = await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "folder/final.md"); engine.recordRename("note.md", "folder/final.md");
    cloud.renameError = "permission denied";
    await expect(synchronize(engine)).rejects.toThrow("permission denied");
    expect(cloud.entries.get("/Obsidian/folder/note.md")?.nid).toBe(nid);
    cloud.renameError = undefined;
    expect(engine.retryTask(db.listFailedTasks()[0]!.id)).toBe(true);
    await synchronize(engine);
    expect(cloud.entries.get("/Obsidian/folder/final.md")?.nid).toBe(nid);
    expect(db.listUnresolvedConflicts()).toEqual([]);
    expect(cloud.calls.filter(c => c === "File.move")).toHaveLength(1);
  });

  it("backfills missing upload identity only at its known original path", async () => {
    const { vault, cloud, engine, db } = await harness();
    cloud.omitUploadNid = true; vault.putFile("note.md", "base");
    await synchronize(engine);
    const nid = cloud.entries.get("/Obsidian/note.md")?.nid;
    expect(db.getBase("note.md")?.nid).toBeUndefined();
    await vault.rename(vault.getFileByPath("note.md")!, "renamed.md"); engine.recordRename("note.md", "renamed.md");
    await synchronize(engine);
    expect(cloud.entries.get("/Obsidian/renamed.md")?.nid).toBe(nid);
  });

  it("does not retry indefinitely when a source error cannot be reconciled", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base"); await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md"); engine.recordRename("note.md", "local.md");
    cloud.renameError = "源文件不存在";
    await expect(synchronize(engine)).rejects.toThrow("源文件不存在");
    expect(cloud.calls.filter(c => c === "File.rename")).toHaveLength(1);
    expect(vault.text("local.md")).toBe("base");
  });

  it.each(["queued", "retry", "failed"])("uses the remote name and preserves local content for a %s divergent rename", async (state) => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "local.md");
    engine.recordRename("note.md", "local.md");
    if (state !== "queued") db.failTask(db.listPendingTasks().find(task => task.kind === "rename")!.id,
      "源文件不存在", state === "retry" ? Date.now() + 60_000 : undefined);
    vault.putFile("local.md", "local edit");
    cloud.rename("/Obsidian/note.md", "/Obsidian/middle.md");
    cloud.rename("/Obsidian/middle.md", "/Obsidian/remote.md");
    await cloud.putFile("/Obsidian/remote.md", "remote edit");

    await synchronize(engine);
    const conflict = vault.paths().find((path) => path.startsWith("local (冲突文件-"));
    expect(conflict).toBeDefined();
    expect(vault.text(conflict!)).toBe("local edit");
    expect(vault.text("remote.md")).toBe("remote edit");
    expect(cloud.paths()).toEqual([conflict, "remote.md"].sort());
    expect(db.listFailedTasks()).toEqual([]);
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
    await synchronize(engine);
    expect(vault.paths()).toEqual([conflict, "remote.md"].sort());
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it("converges equal rename targets without creating a conflict", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "same.md");
    engine.recordRename("note.md", "same.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/same.md");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["same.md"]);
    expect(cloud.paths()).toEqual(["same.md"]);
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it("keeps the original identity through consecutive local renames", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base");
    const nid = await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await vault.rename(vault.getFileByPath("note.md")!, "middle.md");
    engine.recordRename("note.md", "middle.md");
    await vault.rename(vault.getFileByPath("middle.md")!, "final.md");
    engine.recordRename("middle.md", "final.md");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["final.md"]);
    expect(cloud.entries.get("/Obsidian/final.md")?.nid).toBe(nid);
  });

  it.each(["queued", "retry", "failed"])("retires legacy %s rename intent without guessing remote identity", async (state) => {
    const { vault, cloud, engine, db, statuses } = await harness();
    await synchronize(engine);
    vault.putFile("local.md", "same bytes");
    vault.putFile("other.md", "other");
    await cloud.putFile("/Obsidian/remote.md", "same bytes");
    db.putBase("old.md", {kind:"file", size:10, mtime:0, hash:"old"});
    db.enqueue({id:"legacy",kind:"rename",path:"old.md",payload:{destination:"local.md"},nextRunAt:0});
    if (state !== "queued") db.failTask("legacy", "源文件不存在", state === "retry" ? Date.now() + 60_000 : undefined);
    db.saveTransferSession("legacy", {tid:"old",endpoint:"https://store",ticket:"old",fileHash:"old"});
    db.completeTransferBlock("legacy", 1);
    await synchronize(engine);
    expect(vault.paths()).toEqual(["local.md", "other.md", "remote.md"]);
    expect(cloud.paths()).toEqual(vault.paths());
    expect(db.listFailedTasks()).toEqual([]);
    expect(db.listUnresolvedConflicts()).toEqual([]);
    expect(db.getTransferSession("legacy")).toBeUndefined();
    expect(db.completedTransferBlocks("legacy")).toEqual(new Set());
    expect(statuses.some(s => s.warnings?.includes("旧改名任务已失效，无法确认云端对应文件，已保留两端文件并重新比较。"))).toBe(true);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const reopened = new SyncDatabase(new SQL.Database(db.export()));
    expect(reopened.listPendingTasks().some(task => task.id === "legacy")).toBe(false);
    await synchronize(engine);
    expect(statuses.at(-1)?.warnings).toEqual([]);
  });

  it("clears a source-missing rename record so the next sync can compare and upload other files", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    await synchronize(engine);
    db.enqueue({ id: "old-rename", kind: "rename", path: "missing.canvas", payload: { destination: "renamed.canvas" }, nextRunAt: 0 });
    db.failTask("old-rename", "源文件不存在");
    vault.putFile("new.md", "new note");

    expect(engine.removeFailedTask("old-rename")).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", failed: 0,
      message: "失败记录已清除，可重新同步", lastError: undefined, failedTasks: [] });
    expect(cloud.paths()).toEqual([]);
    expect(vault.text("new.md")).toBe("new note");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/new.md")).toBe("new note");
    expect(statuses.at(-1)?.phase).toBe("idle");
  });

  it("refuses failure deletion during synchronization", async () => {
    const { vault, engine, db } = await harness();
    vault.putFile("note.md", "note");
    vault.putFile("failed.md", "keep source present");
    db.enqueue({ id: "bad", kind: "upload", path: "failed.md", payload: {}, nextRunAt: 0 });
    db.failTask("bad", "network");
    const syncing = engine.synchronize(false, async () => {
      expect(engine.removeFailedTask("bad")).toBe(false);
      expect(db.listFailedTasks().some((task) => task.id === "bad")).toBe(true);
      return undefined;
    });
    await syncing;
    expect(engine.removeFailedTask("bad")).toBe(true);
  });

  it("keeps other failure details after deleting only one failed task", async () => {
    const { engine, db, statuses } = await harness();
    for (const id of ["one", "two"]) {
      db.enqueue({ id, kind: "upload", path: `${id}.md`, payload: {}, nextRunAt: 0 });
      db.failTask(id, "network");
    }
    engine.removeFailedTask("one");
    expect(statuses.at(-1)).toMatchObject({ phase: "error", failed: 1, message: "部分文件同步失败" });
    expect(statuses.at(-1)?.failedTasks?.map((task) => task.id)).toEqual(["two"]);
  });

  it("propagates local create, update, rename, delete, and nested folders without extras", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "one");
    vault.mkdir("foldera");
    vault.putFile("foldera/filea", "nested");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["foldera", "foldera/filea", "note.md"]);
    expect(cloud.text("/Obsidian/note.md")).toBe("one");

    vault.putFile("note.md", "two");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/note.md")).toBe("two");

    const file = vault.getFileByPath("note.md")!;
    await vault.rename(file, "renamed.md");
    engine.recordRename("note.md", "renamed.md");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["foldera", "foldera/filea", "renamed.md"]);

    vault.delete("renamed.md");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["foldera", "foldera/filea"]);
  });

  it("drops a stale failed upload after the local source disappears", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("gone.md", "one");
    await synchronize(engine);
    expect(cloud.paths()).toEqual(["gone.md"]);

    db.enqueue({ id: "stale-upload", kind: "upload", path: "gone.md", payload: {}, nextRunAt: 0 });
    db.failTask("stale-upload", "previous upload failed", undefined);
    vault.delete("gone.md");

    await synchronize(engine);

    expect(cloud.paths()).toEqual([]);
    expect(db.listPendingTasks().map((task) => task.id)).not.toContain("stale-upload");
    expect(db.taskCounts()).toEqual({ queued: 0, failed: 0 });
  });

  it("propagates remote create, update, rename, delete, and nested folders without extras", async () => {
    const { vault, cloud, engine } = await harness();
    await cloud.putFile("/Obsidian/note.md", "one");
    cloud.mkdir("/Obsidian/foldera");
    await cloud.putFile("/Obsidian/foldera/filea", "nested");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["foldera", "foldera/filea", "note.md"]);
    expect(vault.text("note.md")).toBe("one");

    await cloud.putFile("/Obsidian/note.md", "two");
    await synchronize(engine);
    expect(vault.text("note.md")).toBe("two");

    cloud.rename("/Obsidian/note.md", "/Obsidian/renamed.md");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["foldera", "foldera/filea", "renamed.md"]);

    cloud.remove("/Obsidian/renamed.md");
    await synchronize(engine);
    expect(vault.paths()).toEqual(["foldera", "foldera/filea"]);
  });

  it("does not inspect or change either side while synchronization is paused", async () => {
    const { vault, cloud, engine, settings } = await harness(true);
    vault.putFile("local.md", "local");
    await cloud.putFile("/Obsidian/remote.md", "remote");

    await expect(engine.synchronize()).resolves.toBe(false);
    expect(vault.paths()).toEqual(["local.md"]);
    expect(cloud.paths()).toEqual(["remote.md"]);

    settings.paused = false;
    await synchronize(engine);
    expect(vault.paths()).toEqual(["local.md", "remote.md"]);
    expect(cloud.paths()).toEqual(["local.md", "remote.md"]);
  });

  it("reports invalid local names while continuing valid files", async () => {
    const { vault, cloud, engine, statuses } = await harness();
    vault.putFile("😀.md", "invalid");
    vault.putFile("bad:name.md", "invalid");
    vault.putFile("valid.md", "valid");

    await expect(synchronize(engine)).resolves.toBeUndefined();
    expect(cloud.paths()).toEqual(["valid.md"]);
    const status = statuses.at(-1)!;
    expect(status.failed).toBe(2);
    expect(status.fileFailures?.map((failure) => failure.path).sort()).toEqual(["bad:name.md", "😀.md"]);
    expect(status.fileFailures?.map((failure) => failure.error.characters)).toEqual([["😀"], [":"]]);
  });

  it("shows all invalid characters for one local file", async () => {
    const { vault, cloud, engine, statuses } = await harness();
    vault.putFile("bad:name<file>.md", "invalid");

    await expect(synchronize(engine)).resolves.toBeUndefined();
    expect(cloud.paths()).toEqual([]);
    expect(statuses.at(-1)?.fileFailures?.[0]?.error.characters).toEqual([":", "<", ">"]);
  });

  it("preserves the local version and converges after both sides modify a file", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    vault.putFile("note.md", "local");
    await cloud.putFile("/Obsidian/note.md", "remote");

    await synchronize(engine);

    const conflict = vault.paths().find((path) => path.startsWith("note (冲突文件-"));
    expect(vault.text("note.md")).toBe("remote");
    expect(conflict).toBeDefined();
    expect(vault.text(conflict!)).toBe("local");
    expect(cloud.text(`/Obsidian/${conflict}`)).toBe("local");
    expect(db.listUnresolvedConflicts()).toEqual([expect.objectContaining({ originalPath: "note.md", conflictPath: conflict })]);

    await synchronize(engine);
    expect(vault.paths()).toEqual([conflict, "note.md"].sort());
    expect(cloud.paths()).toEqual([conflict, "note.md"].sort());
    expect(vault.text("note.md")).toBe("remote");
    expect(vault.text(conflict!)).toBe("local");
  });

  it("writes deterministic conflict markers for real overlapping text edits", async () => {
    const { vault, cloud, engine, db, settings } = await harness();
    settings.conflictStrategy = "merge-with-markers";
    const base = "before\noriginal\nafter\n";
    const expected = "before\n<<<<<<< LOCAL\nfrom local\n=======\nfrom remote\n>>>>>>> REMOTE\nafter\n";
    vault.putFile("note.md", base);
    await cloud.putFile("/Obsidian/note.md", base);
    await synchronize(engine);

    vault.putFile("note.md", "before\nfrom local\nafter\n");
    await cloud.putFile("/Obsidian/note.md", "before\nfrom remote\nafter\n");
    await synchronize(engine);

    expect(vault.text("note.md")).toBe(expected);
    expect(cloud.text("/Obsidian/note.md")).toBe(expected);
    expect(db.listUnresolvedConflicts()).toEqual([]);
    expect(db.listPendingTasks()).toEqual([]);
  });

  it("preserves a local modification when the remote file was deleted", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    vault.putFile("note.md", "local");
    cloud.remove("/Obsidian/note.md");

    await synchronize(engine);

    const conflict = vault.paths().find((path) => path.startsWith("note (冲突文件-"));
    expect(vault.paths()).toEqual([conflict]);
    expect(vault.text(conflict!)).toBe("local");
    expect(cloud.paths()).toEqual([conflict]);

    await synchronize(engine);
    expect(vault.paths()).toEqual([conflict]);
    expect(cloud.paths()).toEqual([conflict]);
  });

  it("preserves a local modification when the same remote nid is renamed", async () => {
    const { vault, cloud, engine } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    vault.putFile("note.md", "local");
    cloud.rename("/Obsidian/note.md", "/Obsidian/renamed.md");

    await synchronize(engine);

    const conflict = vault.paths().find((path) => path.startsWith("note (冲突文件-"));
    expect(vault.text("renamed.md")).toBe("base");
    expect(vault.text(conflict!)).toBe("local");
    expect(cloud.paths().sort()).toEqual([conflict, "renamed.md"].sort());

    await synchronize(engine);
    expect(vault.paths()).toEqual([conflict, "renamed.md"].sort());
    expect(cloud.paths()).toEqual([conflict, "renamed.md"].sort());
  });

  it("keeps a conflicting attachment at its original path if writing the new temporary file fails", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("photo.png", "local");
    await cloud.putFile("/Obsidian/photo.png", "remote");
    const write = vault.adapter.writeBinary;
    vault.adapter.writeBinary = async (path, data, options) => {
      await write(path, data, options);
      if (path.endsWith(".part")) throw new Error("EACCES");
    };
    await expect(synchronize(engine)).rejects.toThrow(/sync task.*failed/);
    expect(vault.paths()).toEqual(["photo.png"]);
    expect(vault.text("photo.png")).toBe("local");
    expect(cloud.text("/Obsidian/photo.png")).toBe("remote");
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it("rechecks the target after a slow mobile write and preserves an edit made during saving", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("photo.png", "base");
    await synchronize(engine);
    await cloud.putFile("/Obsidian/photo.png", "remote");
    const write = vault.adapter.writeBinary;
    let edited = false;
    vault.adapter.writeBinary = async (path, data, options) => {
      await write(path, data, options);
      if (!edited && path.endsWith(".part")) { edited = true; vault.putFile("photo.png", "local"); }
    };
    await synchronize(engine);
    const conflict = db.listUnresolvedConflicts()[0]!;
    expect(vault.text("photo.png")).toBe("remote");
    expect(vault.text(conflict.conflictPath)).toBe("local");
    expect(vault.paths()).toEqual(["photo.png", conflict.conflictPath].sort());
    expect(db.listPendingTasks()).toEqual([]);
  });

  it("restores the original local file when download replacement fails", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.putFile("note.md", "base");
    await cloud.putFile("/Obsidian/note.md", "base");
    await synchronize(engine);
    await cloud.putFile("/Obsidian/note.md", "remote");
    vault.failAtomicReplacement = true;

    await expect(synchronize(engine)).rejects.toThrow(/sync task.*still queued|sync task.*failed/i);

    expect(vault.text("note.md")).toBe("base");
    expect(vault.paths()).toEqual(["note.md"]);
    expect(db.listFailedTasks()).toEqual([expect.objectContaining({ kind: "download", path: "note.md" })]);
  });

  it("finishes verified downloads and releases the engine even when cache cleanup keeps failing", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { vault, cloud, engine, db, statuses } = await harness();
    const bytes = encoder.encode("downloaded");
    const hash = (await cloudFileHashes(bytes)).fileHash;
    await cloud.putFile("/Obsidian/note.md", "downloaded");
    const downloader = new DownloadMachine({ call: vi.fn(async () => ({ https: "https://down1.yunpan.360.cn/intf.php",
      fhash: hash, fsize: bytes.length, chunk_size: 4 })) } as never,
      () => ({ download: vi.fn(async (_method: string, _params: unknown, range: { start: number; end: number }) =>
        bytes.slice(range.start, range.end + 1)) } as never));
    vi.spyOn(cloud.downloader, "download").mockImplementation(input => downloader.download(input));
    const remove = vault.adapter.remove;
    const cleanup = vi.spyOn(vault.adapter, "remove").mockImplementation(async path => {
      if (path.startsWith(".yunpan-sync/downloads/")) throw new Error("EISDIR: cache cleanup failed");
      await remove(path);
    });

    await expect(engine.synchronize(false, async tasks => new Set(tasks.map(task => task.id)))).resolves.toBe(true);
    await expect(engine.waitForIdle()).resolves.toBeUndefined();
    expect(engine.isRunning()).toBe(false);
    expect(vault.text("note.md")).toBe("downloaded");
    expect(statuses.at(-1)).toMatchObject({ phase: "idle", failed: 0, completed: 1 });
    expect(db.getLastSuccessfulSync()).toBeDefined();
    expect(db.getBase("note.md")?.hash).toBe(hash);
    expect(db.listFailedTasks()).toEqual([]);
    expect(db.downloadStates()).toHaveLength(1);
    expect(warning).toHaveBeenCalled();

    cleanup.mockRestore();
    await synchronize(engine);
    expect(db.downloadStates()).toEqual([]);
    expect(vault.paths().filter(path => path.endsWith(".part"))).toEqual([]);
    vi.restoreAllMocks();
  });

  it("uploads at most five local files concurrently through the sync engine", async () => {
    const { vault, cloud, engine } = await harness();
    cloud.uploadDelayMs = 5;
    for (let index = 0; index < 12; index++) vault.putFile(`${index}.md`, String(index));

    await synchronize(engine);

    expect(cloud.peakUploads).toBe(5);
    expect(cloud.paths()).toHaveLength(12);
  });

  it.each(["downloads", "mixed"])("fills exactly five shared file slots for %s", async direction => {
    const { vault, cloud, engine } = await harness();
    let active = 0, peak = 0, uploads = 0, downloads = 0, overlap = false;
    const transfer = async <T>(kind: "upload" | "download", run: () => Promise<T>) => {
      active++; peak = Math.max(peak, active);
      if (kind === "upload") uploads++; else downloads++;
      overlap ||= uploads > 0 && downloads > 0;
      try { await new Promise(resolve => setTimeout(resolve, 5)); return await run(); }
      finally { active--; if (kind === "upload") uploads--; else downloads--; }
    };
    const upload = cloud.uploader.upload.bind(cloud.uploader);
    const download = cloud.downloader.download.bind(cloud.downloader);
    vi.spyOn(cloud.uploader, "upload").mockImplementation(input => transfer("upload", () => upload(input)));
    vi.spyOn(cloud.downloader, "download").mockImplementation(input => transfer("download", () => download(input)));
    for (let i = 0; i < 12; i++) {
      if (direction === "mixed" && i % 2) vault.putFile(`${i}.md`, String(i));
      else await cloud.putFile(`/Obsidian/${i}.md`, String(i));
    }
    await synchronize(engine);
    expect(peak).toBe(5);
    if (direction === "mixed") expect(overlap).toBe(true);
    expect(cloud.paths()).toHaveLength(12);
    expect(vault.paths()).toHaveLength(12);
  });

  it("blocks a failed directory branch while completing an independent branch", async () => {
    const { vault, cloud, engine, db } = await harness();
    vault.mkdir("bad"); vault.mkdir("bad/child"); vault.putFile("bad/child/note.md", "blocked");
    vault.mkdir("good"); vault.putFile("good/note.md", "safe");
    const call = cloud.api.call.bind(cloud.api);
    const directories: string[] = [];
    vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === "File.mkdir") {
        directories.push(String(input.fname));
        if (input.fname === "/Obsidian/bad/") throw new Error("permission denied");
      }
      return call(method, input);
    });
    await expect(synchronize(engine)).rejects.toThrow(/sync tasks failed/);
    expect(directories).not.toContain("/Obsidian/bad/child/");
    expect(cloud.text("/Obsidian/good/note.md")).toBe("safe");
    expect(db.listFailedTasks().map(task => task.path).sort()).toEqual(["bad", "bad/child", "bad/child/note.md"]);
    expect(directories.every(path => path.endsWith("/"))).toBe(true);
  });

  it.each([false, true])("repairs a deleted parent only inside a surviving binding (root deleted: %s)", async deletedRoot => {
    const { vault, cloud, engine } = await harness();
    vault.mkdir("parent");
    await synchronize(engine);
    vault.mkdir("parent/child"); vault.putFile("parent/child/note.md", "safe");
    const call = cloud.api.call.bind(cloud.api);
    let removed = false;
    vi.spyOn(cloud.api, "call").mockImplementation(async (method, input) => {
      if (method === "File.mkdir" && input.fname === "/Obsidian/parent/child/" && !removed) {
        removed = true; cloud.remove(deletedRoot ? "/Obsidian" : "/Obsidian/parent");
        throw new OpenApiError("父节点不存在", 3009);
      }
      return call(method, input);
    });
    if (deletedRoot) {
      await expect(synchronize(engine)).rejects.toThrow(/sync tasks failed/);
      expect(cloud.entries.has("/Obsidian")).toBe(false);
      expect(vault.text("parent/child/note.md")).toBe("safe");
    } else {
      await synchronize(engine);
      expect(cloud.text("/Obsidian/parent/child/note.md")).toBe("safe");
    }
  });

  it("continues uploading later files when one upload fails", async () => {
    const { vault, cloud, engine, db, statuses } = await harness();
    cloud.uploadDelayMs = 2;
    cloud.failUploadPath = "/Obsidian/4.md";
    for (let index = 0; index < 9; index++) vault.putFile(`${index}.md`, String(index));

    await expect(synchronize(engine)).rejects.toThrow(/sync task.*failed/i);

    expect(cloud.paths()).toEqual(["0.md", "1.md", "2.md", "3.md", "5.md", "6.md", "7.md", "8.md"]);
    expect(db.listFailedTasks()).toEqual([expect.objectContaining({ kind: "upload", path: "4.md", state: "failed" })]);
    expect(statuses.at(-1)?.failed).toBe(1);
  });
});

async function sharedNote(contents = "a\nb\nc\n", name = "note.md") {
  const h = await harness();
  h.vault.putFile(name, contents);
  await h.cloud.putFile("/Obsidian/" + name, contents);
  await synchronize(h.engine);
  return h;
}

describe("one-way boundaries and review safety", () => {
  it.each(["receive-only", "send-only"] as const)("keeps both edits and their common base across repeated %s", async mode => {
    const { vault, cloud, db, settings, engine } = await sharedNote();
    settings.syncStrategy = mode;
    const base = db.getBase("note.md");
    vault.putFile("note.md", "LOCAL\nb\nc\n");
    await cloud.putFile("/Obsidian/note.md", "a\nb\nCLOUD\n");
    for (const rebuild of [false, false, true]) {
      expect(await engine.synchronize(rebuild)).toBe(true);
      expect(vault.text("note.md")).toBe("LOCAL\nb\nc\n");
      expect(cloud.text("/Obsidian/note.md")).toBe("a\nb\nCLOUD\n");
      expect(db.getBase("note.md")).toEqual(base);
      expect(db.listPendingTasks()).toHaveLength(0);
    }
    settings.syncStrategy = "two-way";
    await synchronize(engine);
    expect(vault.text("note.md")).toBe("LOCAL\nb\nCLOUD\n");
  });

  it.each(["receive-only", "send-only"] as const)("never splits or uploads independently edited attachments during %s", async mode => {
    const { vault, cloud, db, settings, engine } = await sharedNote("original", "photo.png");
    settings.syncStrategy = mode;
    vault.putFile("photo.png", "local");
    await cloud.putFile("/Obsidian/photo.png", "remote");
    const upload = vi.spyOn(cloud.uploader, "upload");
    const download = vi.spyOn(cloud.downloader, "download");
    await engine.synchronize();
    expect(upload).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(vault.paths()).toEqual(["photo.png"]);
    expect(cloud.paths()).toEqual(["photo.png"]);
    expect(db.listUnresolvedConflicts()).toEqual([]);
  });

  it.each(["receive-only", "send-only"] as const)("preserves independent destination deletions in %s", async mode => {
    const { vault, cloud, settings, engine } = await sharedNote();
    settings.syncStrategy = mode;
    if (mode === "receive-only") vault.delete("note.md"); else cloud.remove("/Obsidian/note.md");
    for (let i = 0; i < 2; i++) await engine.synchronize();
    expect(vault.paths()).toEqual(mode === "receive-only" ? [] : ["note.md"]);
    expect(cloud.paths()).toEqual(mode === "send-only" ? [] : ["note.md"]);
  });

  it.each(["receive-only", "receive-only-restore-local", "send-only", "send-only-overwrite-remote"] as const)(
    "never applies destination renames back to the source in %s", async mode => {
      const { vault, cloud, settings, engine } = await sharedNote();
      settings.syncStrategy = mode;
      const receive = mode.startsWith("receive");
      if (receive) {
        await vault.rename(vault.getFileByPath("note.md")!, "new.md");
        engine.recordRename("note.md", "new.md");
      } else cloud.rename("/Obsidian/note.md", "/Obsidian/new.md");
      await engine.synchronize();
      await engine.synchronize();
      expect(receive ? cloud.paths() : vault.paths()).toEqual(["note.md"]);
      const force = mode === "receive-only-restore-local" || mode === "send-only-overwrite-remote";
      expect(receive ? vault.paths() : cloud.paths()).toEqual([force ? "note.md" : "new.md"]);
    });

  it.each(["clean-merge", "merge-with-markers", "local-wins"] as const)(
    "does not write back a conflict if all uploads were deselected (%s)", async conflictStrategy => {
      const { vault, cloud, settings, engine } = await sharedNote();
      settings.conflictStrategy = conflictStrategy;
      vault.putFile("note.md", "LOCAL\nb\nc\n");
      await cloud.putFile("/Obsidian/note.md", "a\nb\nCLOUD\n");
      const upload = vi.spyOn(cloud.uploader, "upload");
      await engine.synchronize(false, async tasks => new Set(tasks.filter(t => t.kind !== "upload").map(t => t.id)));
      expect(upload).not.toHaveBeenCalled();
      expect(cloud.text("/Obsidian/note.md")).toBe("a\nb\nCLOUD\n");
      expect(vault.text("note.md")).toBe("LOCAL\nb\nc\n");
    });

  it("does not revive an unchecked deletion on the next automatic sync, even after restart", async () => {
    const { vault, cloud, db, settings, engine } = await harness();
    vault.putFile("keep.md", "keep");
    await cloud.putFile("/Obsidian/receive.md", "new");
    settings.syncStrategy = "receive-only-restore-local";
    await engine.synchronize(false, async tasks => new Set(tasks.filter(t => t.path === "receive.md").map(t => t.id)));
    expect(vault.text("receive.md")).toBe("new");
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const restored = new SyncDatabase(new SQL.Database(db.export()));
    const restarted = new SyncEngine(vault as never, restored, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => settings, "42:vault", () => {}, undefined, undefined, async () => cloud.quota);
    await restarted.synchronize();
    expect(vault.text("keep.md")).toBe("keep");
    await synchronize(restarted);
    expect(vault.text("keep.md")).toBeUndefined();
  });

  it.each(["edited", "new", "unchecked", "uncached", "replaced"] as const)(
    "does not recursively trash a folder with %s content", async change => {
      const { vault, cloud, engine } = await harness();
      cloud.mkdir("/Obsidian/folder");
      await cloud.putFile("/Obsidian/folder/a.md", "base");
      await synchronize(engine);
      cloud.remove("/Obsidian/folder");
      if (change === "uncached") {
        vault.loadedFilesOverride = vault.getAllLoadedFiles();
        vault.putFile("folder/new.md", "unseen");
      }
      let first = true;
      await engine.synchronize(false, async tasks => {
        if (first) {
          first = false;
          if (change === "edited") vault.putFile("folder/a.md", "new content");
          if (change === "new") vault.putFile("folder/new.md", "added");
          if (change === "replaced") { vault.delete("folder"); vault.putFile("folder", "changed type"); }
        }
        return new Set(tasks.filter(t => change !== "unchecked" || t.path === "folder").map(t => t.id));
      });
      if (change === "new" || change === "uncached") expect(vault.text("folder/new.md")).toBe(change === "new" ? "added" : "unseen");
      else if (change === "replaced") expect(vault.text("folder")).toBe("changed type");
      else expect(vault.text("folder/a.md")).toBe(change === "edited" ? "new content" : "base");
    });

  it("does not accept a suspicious partial listing as a deletion or cache it as complete", async () => {
    const { engine, cloud, vault, db } = await sharedNote("keep");
    await cloud.putFile("/Obsidian/other.md", "new");
    const orig = cloud.api.call;
    let count = 0;
    cloud.api.call = async <T>(method: string, input: Record<string, unknown>) => {
      const response = await orig<T>(method, input);
      if (method === "File.getList") {
        count++;
        const page = response as { node_list: Array<{ name: string }> };
        page.node_list = page.node_list.filter(node => node.name !== "note.md");
      }
      return response;
    };
    await engine.synchronize();
    expect(count).toBe(4);
    expect(vault.text("note.md")).toBe("keep");
    expect(db.getBase("note.md")).toBeTruthy();
    expect(db.getCursor("42:vault")?.snapshotComplete).toBe(false);
    cloud.api.call = orig;
    await engine.synchronize();
    expect(db.getCursor("42:vault")?.snapshotComplete).toBe(true);
    expect(vault.text("note.md")).toBe("keep");
    expect(vault.text("other.md")).toBe("new");
  });

  it("does not propagate an empty local listing when stat still finds the file", async () => {
    const { engine, cloud, vault } = await sharedNote("keep");
    vi.spyOn(vault.adapter, "list").mockResolvedValueOnce({ files: [], folders: [] });
    await engine.synchronize();
    expect(cloud.calls).not.toContain("File.syncRecycle");
    expect(cloud.text("/Obsidian/note.md")).toBe("keep");
  });
});

describe("reviewed structural changes", () => {
  it("asks again when an approved cloud rename becomes a two-way conflict", async () => {
    const { vault, cloud, engine } = await sharedNote("base");
    await vault.rename(vault.getFileByPath("note.md")!, "local.md");
    engine.recordRename("note.md", "local.md");
    cloud.beforeRename = () => { cloud.beforeRename = undefined; cloud.rename("/Obsidian/note.md", "/Obsidian/remote.md"); };
    let prompts = 0;
    const success = await engine.synchronize(false, async tasks => {
      if (++prompts === 1) return new Set(tasks.map(t => t.id));
      return undefined;
    });
    expect(prompts).toBe(2);
    expect(success).toBe(false);
    expect(vault.paths()).toEqual(["local.md"]);
    expect(cloud.paths()).toEqual(["remote.md"]);
  });

  it("leaves a remote edit at its original name in send-only mode", async () => {
    const { vault, cloud, settings, engine } = await sharedNote("base");
    settings.syncStrategy = "send-only";
    await vault.rename(vault.getFileByPath("note.md")!, "renamed.md");
    engine.recordRename("note.md", "renamed.md");
    await cloud.putFile("/Obsidian/note.md", "remote edit");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/note.md")).toBe("remote edit");
    expect(cloud.calls).not.toContain("File.rename");
    expect(vault.paths()).toEqual(["renamed.md"]);
  });

  it("does not restore a local deletion through a remote rename in receive-only mode", async () => {
    const { vault, cloud, settings, engine } = await sharedNote("base");
    settings.syncStrategy = "receive-only";
    vault.delete("note.md");
    cloud.rename("/Obsidian/note.md", "/Obsidian/renamed.md");
    await synchronize(engine);
    await synchronize(engine);
    expect(vault.paths()).toEqual([]);
    expect(cloud.paths()).toEqual(["renamed.md"]);
  });

  it("only removes empty folders and leaves a late writer in place", async () => {
    const { vault, cloud, engine, db } = await harness();
    cloud.mkdir("/Obsidian/folder"); cloud.mkdir("/Obsidian/folder/sub");
    await cloud.putFile("/Obsidian/folder/sub/n.md", "base");
    await synchronize(engine);
    cloud.remove("/Obsidian/folder");
    const remove = vault.adapter.rmdir;
    const spy = vi.spyOn(vault.adapter, "rmdir").mockImplementation(async (path, recursive) => {
      await remove(path, recursive);
      if (path === "folder/sub") vault.putFile("folder/new.md", "late");
    });
    await synchronize(engine);
    expect(spy.mock.calls).toEqual([["folder/sub", false]]);
    expect(vault.text("folder/new.md")).toBe("late");
    expect(db.getBase("folder")).toBeTruthy();
  });
});

describe("version checks between review and commit", () => {
  it.each([false, true])("does not overwrite a same-size edit with identical mtime (and same ctime %s)", async keepCtime => {
    const { engine, vault, cloud, db } = await sharedNote("base");
    await cloud.putFile("/Obsidian/note.md", "next");
    let first = true;
    await engine.synchronize(false, async tasks => {
      if (first) {
        first = false;
        const old = await vault.adapter.stat("note.md");
        vault.putFile("note.md", "mine");
        const current = vault.entries.get("note.md")!;
        if (current.kind === "file") {
          current.mtime = old!.mtime;
          if (keepCtime) current.ctime = old!.ctime;
        }
      }
      return new Set(tasks.map(t => t.id));
    });
    expect(vault.paths().some(path => vault.text(path) === "mine")).toBe(true);
    expect(vault.text("note.md")).toBe("next");
    expect(db.listUnresolvedConflicts()).toHaveLength(1);
  });

  it.each(["newer", "replacement", "local-return", "frozen-version"] as const)(
    "does not recycle the cloud path after %s", async change => {
      const { vault, cloud, engine } = await sharedNote("base");
      vault.delete("note.md");
      let first = true;
      await engine.synchronize(false, async tasks => {
        if (first) {
          first = false;
          const version = cloud.version;
          if (change === "local-return") vault.putFile("note.md", "mine");
          else {
            if (change === "replacement") cloud.remove("/Obsidian/note.md");
            await cloud.putFile("/Obsidian/note.md", change === "replacement" ? "base" : "next");
            if (change === "frozen-version") cloud.version = version;
          }
        }
        return new Set(tasks.map(t => t.id));
      });
      expect(cloud.calls).not.toContain("File.syncRecycle");
      expect(cloud.text("/Obsidian/note.md")).toBe(change === "local-return" || change === "replacement" ? "base" : "next");
      if (change === "local-return") expect(vault.text("note.md")).toBe("mine");
    });

  it("checks the contents of a cloud folder even when its own version is stable", async () => {
    const { vault, cloud, engine, db } = await harness();
    cloud.mkdir("/Obsidian/folder");
    await cloud.putFile("/Obsidian/folder/a.md", "a");
    await synchronize(engine);
    vault.delete("folder");
    await engine.synchronize(false, async tasks => {
      await cloud.putFile("/Obsidian/folder/new.md", "remote");
      return new Set(tasks.map(t => t.id));
    });
    expect(cloud.calls).not.toContain("File.syncRecycle");
    expect(cloud.text("/Obsidian/folder/new.md")).toBe("remote");
    expect(db.getBase("folder/a.md")).toBeDefined();
  });

  it.each(["existing", "new"] as const)("does not upload to a changed %s cloud path", async state => {
    const { vault, cloud, engine } = state === "existing" ? await sharedNote("base") : await harness();
    vault.putFile("note.md", "mine");
    let first = true;
    await engine.synchronize(false, async tasks => {
      if (first) { first = false; await cloud.putFile("/Obsidian/note.md", "next"); }
      return new Set(tasks.map(t => t.id));
    });
    expect(cloud.text("/Obsidian/note.md")).toBe("next");
    expect(vault.paths().some(path => vault.text(path) === "mine")).toBe(true);
  });

  it("does not remove a local file when a cloud deletion is undone in the preview", async () => {
    const { vault, cloud, engine } = await sharedNote("base");
    cloud.remove("/Obsidian/note.md");
    let first = true;
    await engine.synchronize(false, async tasks => {
      if (first) { first = false; await cloud.putFile("/Obsidian/note.md", "base"); }
      return new Set(tasks.map(t => t.id));
    });
    expect(vault.text("note.md")).toBe("base");
    expect(cloud.text("/Obsidian/note.md")).toBe("base");
  });
});

describe("preview cancellation and binding changes", () => {
  it("leaves folder and child baselines intact when a recycle is cancelled", async () => {
    const { vault, cloud, engine, db } = await harness();
    cloud.mkdir("/Obsidian/dir");
    await cloud.putFile("/Obsidian/dir/n.md", "base");
    await synchronize(engine);
    const old = db.getBases();
    vault.delete("dir");
    expect(await engine.synchronize(false, async () => undefined)).toBe(false);
    expect(db.getBases()).toEqual(old);
    expect(cloud.text("/Obsidian/dir/n.md")).toBe("base");
    let retry: string[] = [];
    await engine.synchronize(false, async tasks => {
      retry = tasks.map(t => t.kind + ":" + t.path);
      return new Set(tasks.map(t => t.id));
    });
    expect(retry).toEqual(["recycle:dir"]);
    expect(cloud.paths()).toEqual([]);
    expect(vault.paths()).toEqual([]);
  });

  it("does not advance identical, dropped or text baselines before accepting the plan", async () => {
    const { vault, cloud, engine, db } = await sharedNote("base");
    const old = db.getBases();
    vault.delete("note.md"); cloud.remove("/Obsidian/note.md");
    vault.putFile("common.md", "shared"); await cloud.putFile("/Obsidian/common.md", "shared");
    vault.putFile("other.md", "local");
    await engine.synchronize(false, async () => undefined);
    expect(db.getBases()).toEqual(old);
    expect(db.getBaseContent("note.md", old.get("note.md")!.hash!)).toBeDefined();
    await synchronize(engine);
    expect(db.getBase("note.md")).toBeUndefined();
    expect(db.getBase("common.md")).toBeDefined();
  });

  it("requires a new initial preview after resetting a previously confirmed binding", async () => {
    const { vault, engine, db, settings } = await sharedNote("base");
    expect(engine.needsInitialConfirmation()).toBe(false);
    db.resetSyncState();
    settings.syncStrategy = "receive-only-restore-local";
    vault.putFile("extra.md", "keep");
    expect(engine.needsInitialConfirmation()).toBe(true);
    await expect(engine.synchronize()).rejects.toThrow("首次同步需要用户确认");
    expect(vault.text("extra.md")).toBe("keep");
  });
});

describe("stale task retry budget", () => {
  it("finishes the other files when eight different targets change during successive previews", async () => {
    const { engine, cloud, vault, db, statuses } = await harness();
    const paths = Array.from({ length: 50 }, (_, i) => String(i).padStart(2, "0") + ".md");
    for (const path of paths) {
      vault.putFile(path, "base");
      await cloud.putFile("/Obsidian/" + path, "base");
    }
    await synchronize(engine);
    for (const path of paths) await cloud.putFile("/Obsidian/" + path, "next");
    const changed: string[] = [];
    const ok = await engine.synchronize(false, async tasks => {
      const next = tasks.find(t => t.kind === "download" && !changed.includes(t.path));
      if (next && changed.length < 8) {
        changed.push(next.path);
        vault.putFile(next.path, "mine" + changed.length);
      }
      return new Set(tasks.map(t => t.id));
    });
    expect(ok).toBe(true);
    expect(changed).toHaveLength(8);
    for (const path of paths.filter(path => !changed.includes(path))) expect(vault.text(path)).toBe("next");
    for (let i = 1; i <= changed.length; i++) expect(vault.paths().some(p => vault.text(p) === "mine" + i)).toBe(true);
    expect(db.listFailedTasks()).toEqual([]);
    expect(statuses.at(-1)?.skippedFiles?.map(f => f.path)).toContain(changed.at(-1));
    expect(statuses.at(-1)?.message).toContain("跳过");
    expect(statuses.at(-1)?.completed).toBeGreaterThanOrEqual(42);
  });
});

describe("mobile no-change scans", () => {
  it("does not read 400 unchanged attachments, rewrite their bases, or export another full database", async () => {
    const vault = new MemoryVault();
    const cloud = new MemoryCloud();
    const storage = new MemoryVault();
    storage.mkdir("plugin");
    const persistence = await DatabasePersistence.open(storage.adapter as never, "plugin");
    const db = persistence.database;
    const engine = new SyncEngine(vault as never, db, cloud.api as never, cloud.uploader as never,
      cloud.downloader as never, () => ({ ...DEFAULT_SETTINGS, remoteRoot: "/Obsidian/" }), "42:vault",
      () => {}, mode => persistence.save(mode), undefined, async () => cloud.quota);
    const contents = "x".repeat(32 * 1024);
    for (let i = 0; i < 400; i++) {
      vault.putFile(i + ".png", contents);
      await cloud.putFile("/Obsidian/" + i + ".png", contents);
    }
    await synchronize(engine);
    expect(db.getBases().size).toBe(400);
    const read = vi.spyOn(vault.adapter, "readBinary");
    const base = vi.spyOn(db, "putBase");
    const write = vi.spyOn(storage.adapter, "writeBinary");
    const full = vi.spyOn(db, "export");
    for (let i = 0; i < 2; i++) {
      await synchronize(engine);
      await persistence.save();
      expect(read).not.toHaveBeenCalled();
      expect(base).not.toHaveBeenCalled();
      expect(full).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledOnce();
      const [path, bytes] = write.mock.calls[0]!;
      expect(path).toMatch(/sync\.sqlite\.progress\.tmp$/);
      expect(bytes.byteLength).toBeLessThan(2048);
      expect(db.getDiagnostics()).toMatchObject({ reusedFiles: 400, localBytes: 0 });
      write.mockClear();
    }
    const lastSuccess = db.getLastSuccessfulSync();
    await persistence.close();
    const restored = await DatabasePersistence.open(storage.adapter as never, "plugin");
    expect(restored.database.getLastSuccessfulSync()).toBe(lastSuccess);
    expect(restored.database.getDiagnostics()).toMatchObject({ reusedFiles: 400 });
    expect(restored.database.getBases().size).toBe(400);
    await restored.close();
  });

  it("re-reads an event with identical metadata, and all files on an explicit repair", async () => {
    const { vault, cloud, engine } = await sharedNote("base", "event.png");
    const entry = vault.entries.get("event.png")!;
    if (entry.kind === "file") entry.data = encoder.encode("edit");
    engine.invalidateLocal("event.png");
    await synchronize(engine);
    expect(cloud.text("/Obsidian/event.png")).toBe("edit");
    const read = vi.spyOn(vault.adapter, "readBinary");
    await synchronize(engine);
    expect(read).not.toHaveBeenCalled();
    await engine.synchronize(true);
    expect(read).toHaveBeenCalledWith("event.png");
  });
});

describe("conflict transfer and actual object types", () => {
  it("fetches a same-line conflict only once, keeping the local copy and remote version", async () => {
    const { vault, cloud, db, engine } = await sharedNote("base");
    vault.putFile("note.md", "local");
    await cloud.putFile("/Obsidian/note.md", "cloud");
    const download = vi.spyOn(cloud.downloader, "download");
    await synchronize(engine);
    expect(download).toHaveBeenCalledTimes(1);
    expect(vault.text("note.md")).toBe("cloud");
    expect(vault.text(db.listUnresolvedConflicts()[0]!.conflictPath)).toBe("local");
  });

  it("can prefer the server with zero capacity and no upload", async () => {
    const { vault, cloud, settings, engine } = await sharedNote("base");
    vault.putFile("note.md", "local");
    await cloud.putFile("/Obsidian/note.md", "cloud");
    cloud.quota.availableBytes = 0;
    settings.conflictStrategy = "remote-wins";
    const upload = vi.spyOn(cloud.uploader, "upload");
    await synchronize(engine);
    expect(upload).not.toHaveBeenCalled();
    expect(vault.text("note.md")).toBe("cloud");
  });

  it.each(["receive-only-restore-local", "send-only-overwrite-remote"] as const)(
    "changes local file versus remote folder into the authoritative type for %s", async mode => {
      const { vault, cloud, engine, settings, db } = await harness();
      settings.syncStrategy = mode;
      vault.putFile("obj", "file");
      cloud.mkdir("/Obsidian/obj"); await cloud.putFile("/Obsidian/obj/child", "cloud");
      await synchronize(engine);
      await synchronize(engine);
      const folder = mode === "receive-only-restore-local";
      expect(vault.paths()).toEqual(folder ? ["obj", "obj/child"] : ["obj"]);
      expect(cloud.paths()).toEqual(vault.paths());
      expect(cloud.entries.get("/Obsidian/obj")?.isDir).toBe(folder);
      expect(db.getBase("obj")?.kind).toBe(folder ? "directory" : "file");
      expect(vault.text(folder ? "obj/child" : "obj")).toBe(folder ? "cloud" : "file");
      expect(cloud.text(folder ? "/Obsidian/obj/child" : "/Obsidian/obj")).toBe(folder ? "cloud" : "file");
    });

  it.each(["receive-only-restore-local", "send-only-overwrite-remote"] as const)(
    "changes local folder versus remote file into the authoritative type for %s", async mode => {
      const { vault, cloud, engine, settings, db } = await harness();
      settings.syncStrategy = mode;
      vault.mkdir("obj"); vault.putFile("obj/child", "local");
      await cloud.putFile("/Obsidian/obj", "file");
      await synchronize(engine);
      await synchronize(engine);
      const folder = mode === "send-only-overwrite-remote";
      expect(vault.paths()).toEqual(folder ? ["obj", "obj/child"] : ["obj"]);
      expect(cloud.paths()).toEqual(vault.paths());
      expect(cloud.entries.get("/Obsidian/obj")?.isDir).toBe(folder);
      expect(db.getBase("obj")?.kind).toBe(folder ? "directory" : "file");
      expect(vault.text(folder ? "obj/child" : "obj")).toBe(folder ? "local" : "file");
      expect(cloud.text(folder ? "/Obsidian/obj/child" : "/Obsidian/obj")).toBe(folder ? "local" : "file");
    });

  it.each(["download", "write", "edit"] as const)("keeps the original folder until a replacement file is safe (%s)", async failure => {
    const { vault, cloud, engine, settings, db } = await harness();
    settings.syncStrategy = "receive-only-restore-local";
    vault.mkdir("obj"); vault.putFile("obj/child", "local");
    await cloud.putFile("/Obsidian/obj", "cloud");
    if (failure === "download") vi.spyOn(cloud.downloader, "download").mockRejectedValue(new Error("network"));
    if (failure === "write") vault.failAtomicReplacement = true;
    if (failure === "edit") {
      const download = cloud.downloader.download;
      cloud.downloader.download = async input => { vault.putFile("obj/new", "added"); return download(input); };
      await synchronize(engine);
      expect(vault.text("obj/new")).toBe("added");
    } else await expect(synchronize(engine)).rejects.toThrow();
    expect(vault.text("obj/child")).toBe("local");
    expect(db.getBase("obj")).toBeUndefined();
    expect(vault.paths().some(name => name.includes(".yunpan-sync-"))).toBe(false);
  });
});

describe("single task retry scope", () => {
  it("retains unrelated failures and transfer tickets and does not start new transfers", async () => {
    const { db, engine, cloud, vault } = await harness();
    db.confirmBinding("42:vault");
    for (const id of ["one", "two"]) {
      vault.putFile(id, id);
      db.enqueue({ id, kind: "upload", path: id, payload: {} });
      db.failTask(id, "network");
    }
    vault.putFile("unrelated", "new file");
    db.saveTransferSession("two", { tid: "two", ticket: "t", endpoint: "url", fileHash: "h" });
    expect(engine.retryTask("one")).toBe(true);
    expect(await engine.synchronize(false, async tasks => {
      expect(tasks.map(t => t.path)).toEqual(["one"]);
      return new Set(tasks.map(t => t.id));
    }, undefined, { syncStrategy: "two-way", conflictStrategy: "clean-merge", retryTaskId: "one" })).toBe(true);
    expect(cloud.paths()).toEqual(["one"]);
    expect(db.listFailedTasks().map(t => t.id)).toEqual(["two"]);
    expect(db.getTransferSession("two")?.tid).toBe("two");
    expect(db.listPendingTasks().map(t => t.id)).toEqual(["two"]);
  });
});

describe("final sync summaries", () => {
  it("separates a file one byte above the size ceiling from failures or an unrestricted no-op", async () => {
    const { engine, settings, statuses, vault, cloud } = await harness();
    settings.maxFileSizeMB = 1;
    vault.putFile("image.png", "x".repeat(FILE_SIZE_MB + 1));
    await synchronize(engine);
    expect(statuses.at(-1)).toMatchObject({
      phase: "idle", completed: 0, failed: 0, message: "参与同步的文件已是最新，按规则排除 1 项",
      skippedFiles: [{ path: "image.png", excludedByRule: true, size: FILE_SIZE_MB + 1 }],
    });
    expect(cloud.paths()).toEqual([]);
  });

  it("reports actual changes after a directory and six files have been removed", async () => {
    const { engine, statuses, vault, cloud } = await harness();
    cloud.mkdir("/Obsidian/dir");
    for (let i = 0; i < 6; i++) await cloud.putFile("/Obsidian/dir/" + i, "text");
    await synchronize(engine);
    expect(vault.paths()).toHaveLength(7);
    cloud.remove("/Obsidian/dir");
    await synchronize(engine);
    expect(vault.paths()).toEqual([]);
    expect(statuses.at(-1)).toMatchObject({
      message: "同步完成", phase: "idle", completed: 7, operationCompleted: 7, operationTotal: 7, skippedFiles: [],
    });
    await synchronize(engine);
    expect(statuses.at(-1)).toMatchObject({ message: "已是最新", completed: 0 });
  });

  it("shows unchecked paths alongside distinct rule exclusions and deduplicates local and remote entries", async () => {
    const { engine, statuses, vault, settings, cloud } = await harness();
    settings.maxFileSizeMB = 3 / FILE_SIZE_MB;
    vault.putFile("image.png", "1234");
    await cloud.putFile("/Obsidian/image.png", "1234");
    vault.putFile("left", "1");
    vault.putFile("right", "2");
    await engine.synchronize(false, async tasks => new Set(tasks.filter(t => t.path === "left").map(t => t.id)));
    expect(statuses.at(-1)).toMatchObject({
      message: "同步完成，按规则排除 1 项，已跳过 1 个文件", completed: 1, operationTotal: 1,
      skippedFiles: [{ path: "image.png", excludedByRule: true, source: "remote" }, { path: "right", reason: expect.stringContaining("未勾选") }],
    });
  });
});

describe("conditional writes and retry boundaries", () => {
  it("charges the growth of a clean merge, including a zero-growth overwrite with a full cloud", async () => {
    const { vault, cloud, engine, db } = await sharedNote();
    vault.putFile("note.md", "A\nb\nc\n");
    await cloud.putFile("/Obsidian/note.md", "a\nb\nC\n");
    cloud.quota.availableBytes = 0;
    const download = vi.spyOn(cloud.downloader, "download");
    await synchronize(engine);
    expect(download).toHaveBeenCalledOnce();
    expect(vault.text("note.md")).toBe("A\nb\nC\n");
    expect(cloud.text("/Obsidian/note.md")).toBe("A\nb\nC\n");
    expect(db.listUnresolvedConflicts()).toHaveLength(0);
  });

  it("checks the growth of conflict markers before changing local text or uploading", async () => {
    const { vault, cloud, engine, settings } = await sharedNote("base");
    settings.conflictStrategy = "merge-with-markers";
    vault.putFile("note.md", "local");
    await cloud.putFile("/Obsidian/note.md", "cloud");
    cloud.quota.availableBytes = 5;
    const upload = vi.spyOn(cloud.uploader, "upload");
    await expect(synchronize(engine)).rejects.toMatchObject({ kind: "capacity" });
    expect(upload).not.toHaveBeenCalled();
    expect(vault.text("note.md")).toBe("local");
    expect(cloud.text("/Obsidian/note.md")).toBe("cloud");
    cloud.quota.availableBytes = 200;
    await synchronize(engine);
    expect(cloud.text("/Obsidian/note.md")).toContain("<<<<<<< LOCAL");
  });

  it("retains a failed upload when retrying an unrelated download in receive-only mode", async () => {
    const { db, engine, cloud, vault } = await harness();
    db.confirmBinding("42:vault");
    const nid = await cloud.putFile("/Obsidian/download", "cloud");
    vault.putFile("upload", "local");
    db.enqueue({ id: "one", kind: "download", path: "download", nid, payload: {} });
    db.enqueue({ id: "two", kind: "upload", path: "upload", payload: {} });
    db.saveTransferSession("two", { tid: "two", ticket: "t", endpoint: "url", fileHash: "h" });
    for (const id of ["one", "two"]) db.failTask(id, "network");
    expect(engine.retryTask("one")).toBe(true);
    await engine.synchronize(false, async tasks => new Set(tasks.map(t => t.id)), undefined,
      { syncStrategy: "receive-only", conflictStrategy: "clean-merge", retryTaskId: "one" });
    expect(vault.text("download")).toBe("cloud");
    expect(db.listFailedTasks().map(t => t.id)).toEqual(["two"]);
    expect(db.getTransferSession("two")?.tid).toBe("two");
  });

  it("does not publish over a new cloud file appearing while a small upload is in progress", async () => {
    const { engine, cloud, vault, statuses } = await harness();
    vault.putFile("upload", "local");
    const upload = cloud.uploader.upload;
    cloud.uploader.upload = async input => {
      await cloud.putFile(input.path, "other device");
      return upload(input);
    };
    await synchronize(engine);
    expect(vault.text("upload")).toBe("local");
    expect(cloud.text("/Obsidian/upload")).toBe("other device");
    expect(statuses.at(-1)?.skippedFiles).toMatchObject([{ path: "upload" }]);
  });
});

describe("two independent vaults sharing a cloud directory", () => {
  it.each(["two-way", "send-only", "receive-only", "send-only-overwrite-remote", "receive-only-restore-local"] as const)(
    "respects %s across an independent writer, two reads and a database reopen", async mode => {
      const a = await harness();
      const { vault, db, settings } = await harness();
      const { cloud } = a;
      const open = (database: SyncDatabase) => new SyncEngine(vault as never, database, cloud.api as never,
        cloud.uploader as never, cloud.downloader as never, () => settings, "42:second", () => {},
        undefined, undefined, async () => cloud.quota);
      const second = open(db);
      a.vault.putFile("note.md", "a\nb\nc\n");
      await synchronize(a.engine);
      await synchronize(second);
      expect(vault.text("note.md")).toBe("a\nb\nc\n");
      vault.putFile("note.md", "A\nb\nc\n");
      a.vault.putFile("note.md", "a\nb\nC\n");
      await synchronize(a.engine);
      settings.syncStrategy = mode;
      const merged = mode === "two-way";
      const expectedLocal = merged ? "A\nb\nC\n" : mode === "receive-only-restore-local" ? "a\nb\nC\n" : "A\nb\nc\n";
      const expectedRemote = merged ? "A\nb\nC\n" : mode === "send-only-overwrite-remote" ? "A\nb\nc\n" : "a\nb\nC\n";
      const check = () => {
        expect(vault.text("note.md")).toBe(expectedLocal);
        expect(cloud.text("/Obsidian/note.md")).toBe(expectedRemote);
        expect(vault.paths()).toEqual(["note.md"]);
        expect(cloud.paths()).toEqual(["note.md"]);
      };
      await synchronize(second);
      check();
      await second.synchronize();
      check();
      const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
      const restored = new SyncDatabase(new SQL.Database(db.export()));
      db.close();
      const restart = open(restored);
      expect(restart.needsInitialConfirmation()).toBe(false);
      await restart.synchronize();
      check();
      await synchronize(a.engine);
      expect(a.vault.text("note.md")).toBe(expectedRemote);
      check();
      restored.close();
      a.db.close();
    });

  it("does not execute a dismissed destructive preview from an automatic trigger", async () => {
    const { engine, vault, cloud, db } = await sharedNote("base");
    cloud.remove("/Obsidian/note.md");
    expect(await engine.synchronize(false, async () => undefined)).toBe(false);
    expect(db.getBase("note.md")).toBeDefined();
    await engine.synchronize();
    expect(vault.text("note.md")).toBe("base");
    await synchronize(engine);
    expect(vault.text("note.md")).toBeUndefined();
    expect(db.pendingReview()).toEqual([]);
  });

  it("retires an obsolete hold after a full manual comparison shows matching contents", async () => {
    const { engine, vault, cloud, db } = await sharedNote("base");
    await cloud.putFile("/Obsidian/note.md", "remote");
    vault.putFile("other.md", "other");
    await engine.synchronize(false, async tasks => new Set(tasks.filter(t => t.path === "other.md").map(t => t.id)));
    expect(db.pendingReview()).toEqual(["note.md"]);
    vault.putFile("note.md", "remote");
    await synchronize(engine);
    expect(db.pendingReview()).toEqual([]);
    await cloud.putFile("/Obsidian/note.md", "updated");
    await engine.synchronize();
    expect(vault.text("note.md")).toBe("updated");
  });
});
