import { describe, expect, it, vi } from "vitest";
import initSqlJs from "sql.js";
import { DEFAULT_REMOTE_PAGE_SIZE, RemoteIndexer, directorySnapshotScope } from "../src/sync/remote-indexer.js";
import { SyncDatabase } from "../src/storage/database.js";
import { OpenApiError } from "../src/net/openapi-client.js";

async function harness(count = 205) {
  const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
  const db = new SyncDatabase(new SQL.Database());
  const nodes = Array.from({ length: count }, (_, i) => ({ nid: `f${i}`, pid: "root", name: `/Bound/file${i}.md`,
    type: "0", count_size: "10", file_hash: "hash", modify_time: "123", nv: "2" }));
  let version = "17634529471902968";
  const call = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
    if (method === "User.getVersion") return { ver: version };
    if (method !== "File.getList" || input.path !== "/Bound/") throw new Error(`unexpected ${method} ${input.path}`);
    const offset = (Number(input.page) - 1) * Number(input.page_size);
    return { data: { has_next_page: offset + Number(input.page_size) < nodes.length, total: nodes.length,
      node_list: nodes.slice(offset, offset + Number(input.page_size)) } };
  });
  const indexer = new RemoteIndexer({ call } as never, db, "account", 200, { remoteRoot: "/Bound/" });
  return { SQL, db, nodes, call, indexer, setVersion: (value: string) => { version = value; } };
}

describe("bound-directory cloud index", () => {
  it("isolates a directory filename error, retains its old children and retries incomplete scans", async () => {
    const { db, call, indexer } = await harness(0);
    db.upsertRemoteNode({ nid: "old", pid: "dir", path: "/Bound/problem/old.md", name: "old.md", isDir: false,
      version: 1, hash: "old", size: 3, mtime: 1 });
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: "12" };
      if (input.path === "/Bound/problem/") throw new OpenApiError("无效的文件名", 456);
      return { node_list: [{ nid: "dir", name: "problem", type: 1 }, { nid: "good", name: "good.md", type: 0, size: 3 }], has_next_page: false };
    });
    await indexer.update();
    expect(indexer.failures).toEqual([expect.objectContaining({ path: "/Bound/problem", nid: "dir" })]);
    expect(db.getRemoteNode("old")?.hash).toBe("old");
    expect(db.getRemoteNode("good")).toBeDefined();
    expect(db.getCursor("account")?.snapshotComplete).toBe(false);
    call.mockClear();
    await indexer.update();
    expect(call.mock.calls.some(([, input]) => input.path === "/Bound/problem/")).toBe(true);
  });
  it("paginates metadata only and preserves list metadata aliases and absolute paths", async () => {
    const { db, call, indexer } = await harness();
    await indexer.update();
    expect(db.getRemoteNodes()).toHaveLength(205);
    expect(db.getRemoteNode("f0")).toMatchObject({ path: "/Bound/file0.md", name: "file0.md",
      size: 10, hash: "hash", mtime: 123, version: 2 });
    expect(call.mock.calls.filter(([method]) => method === "File.getList").map(([, input]) => input)).toEqual([
      expect.objectContaining({ path: "/Bound/", page: 1, page_size: 200, download_ext: 0 }),
      expect.objectContaining({ path: "/Bound/", page: 2, page_size: 200, download_ext: 0 }),
    ]);
    expect(call.mock.calls.some(([method]) => method.startsWith("Incr."))).toBe(false);
    db.close();
  });

  it("requests 500 nodes per page by default", async () => {
    const { db, call } = await harness(505);
    const indexer = new RemoteIndexer({ call } as never, db, "account", undefined, { remoteRoot: "/Bound/" });
    await indexer.update();
    expect(DEFAULT_REMOTE_PAGE_SIZE).toBe(500);
    expect(call.mock.calls.filter(([method]) => method === "File.getList").map(([, input]) => input))
      .toEqual([expect.objectContaining({ page: 1, page_size: 500 }), expect.objectContaining({ page: 2, page_size: 500 })]);
    expect(db.getRemoteNodes()).toHaveLength(505);
    db.close();
  });

  it("retries an inconsistent count from page one without publishing or mixing partial scans", async () => {
    const { db, call, indexer, setVersion } = await harness(2);
    await indexer.update();
    const snapshot = db.getRemoteNodes(); const cursor = db.getCursor("account");
    setVersion("17634529471902969"); call.mockClear();
    let scans = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: "17634529471902969" };
      expect(input.page).toBe(1);
      expect(db.getRemoteNodes()).toEqual(snapshot); expect(db.getCursor("account")).toEqual(cursor);
      scans++;
      return { node_list: [{ nid: scans === 1 ? "discarded" : "final", name: scans === 1 ? "discarded.md" : "final.md", type: 0 }],
        total: scans === 1 ? 2 : 1, has_next_page: false };
    });
    await indexer.update();
    expect(scans).toBe(2);
    expect(db.getRemoteNodes().map(node => node.nid)).toEqual(["final"]);
    expect(db.getCursor("account")?.snapshotComplete).toBe(true);
    db.close();
  });

  it.each([0, 1, 50])("accepts explicit page boundaries after three count retries (reported total %s)", async total => {
    const { db, call, indexer } = await harness(0);
    const requests: number[] = [];
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: "1" };
      const page = Number(input.page); requests.push(page);
      // A server may cap page size below the requested 200 items.
      return { node_list: [{ nid: `f${page}`, name: `file${page}.md`, type: 0 }], total, has_next_page: page < 2 };
    });
    await indexer.update();
    expect(requests).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
    expect(db.getRemoteNodes().map(node => node.nid).sort()).toEqual(["f1", "f2"]);
    expect(indexer.failures).toEqual([]);
    expect(indexer.uncertainDirectories.size).toBe(1);
    expect(db.getCursor("account")?.snapshotComplete).toBe(false);
    db.close();
  });

  it("retries changing totals within a listing then accepts the actual pages", async () => {
    const { db, call, indexer } = await harness(0);
    let scans = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: "1" };
      const page = Number(input.page); if (page === 1) scans++;
      return { node_list: [{ nid: `f${page}`, name: `file${page}.md`, type: 0 }], total: page,
        has_next_page: page < 2 };
    });
    await indexer.update();
    expect(scans).toBe(4); expect(db.getRemoteNodes()).toHaveLength(2);
    db.close();
  });

  it("uses an empty terminal page when only total metadata is available and overreported", async () => {
    const { db, call, indexer } = await harness(0);
    const requests: number[] = [];
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: "1" };
      const page = Number(input.page); requests.push(page);
      return { node_list: page === 1 ? [{ nid: "f1", name: "file.md", type: 0 }] : [], total: 3 };
    });
    await indexer.update();
    expect(requests).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
    expect(db.getRemoteNodes().map(node => node.nid)).toEqual(["f1"]);
    db.close();
  });

  it("does not retry a normal empty directory", async () => {
    const { db, call, indexer } = await harness(0);
    await indexer.update();
    expect(call.mock.calls.filter(([method]) => method === "File.getList")).toHaveLength(1);
    expect(db.getCursor("account")?.snapshotComplete).toBe(true);
    db.close();
  });

  it("preserves the complete snapshot if a count retry encounters a network error", async () => {
    const { db, call, indexer } = await harness(1);
    await indexer.update();
    const snapshot = db.getRemoteNodes(); const cursor = db.getCursor("account");
    let scans = 0;
    call.mockImplementation(async method => {
      if (method === "User.getVersion") return { ver: "99" };
      if (++scans === 2) throw new Error("network unavailable");
      return { node_list: [], total: 3, has_next_page: false };
    });
    await expect(indexer.rebuild()).rejects.toThrow("network unavailable");
    expect(scans).toBe(2);
    expect(db.getRemoteNodes()).toEqual(snapshot); expect(db.getCursor("account")).toEqual(cursor);
    db.close();
  });

  it("honors cancellation between count retries without publishing a partial snapshot", async () => {
    const { db, call, indexer } = await harness(1);
    await indexer.update();
    const snapshot = db.getRemoteNodes(); const cursor = db.getCursor("account");
    let scans = 0; let stop = false;
    call.mockImplementation(async method => {
      if (method === "User.getVersion") { if (scans === 1) stop = true; return { ver: "99" }; }
      scans++;
      return { node_list: [], total: 3, has_next_page: false };
    });
    const interrupted = new RemoteIndexer({ call } as never, db, "account", 200, { remoteRoot: "/Bound/",
      check: () => { if (stop) throw new Error("stopped"); } });
    await expect(interrupted.rebuild()).rejects.toThrow("stopped");
    expect(scans).toBe(1);
    expect(db.getRemoteNodes()).toEqual(snapshot); expect(db.getCursor("account")).toEqual(cursor);
    db.close();
  });

  it("skips unchanged listings but distinguishes adjacent large version strings", async () => {
    const { db, call, indexer, setVersion } = await harness(1);
    await indexer.update(); call.mockClear(); await indexer.update();
    expect(call.mock.calls.map(([method]) => method)).toEqual(["User.getVersion"]);
    setVersion("17634529471902969"); call.mockClear(); await indexer.update();
    expect(call.mock.calls.filter(([method]) => method === "File.getList")).toHaveLength(1);
    db.close();
  });

  it("migrates a global snapshot without clearing confirmed bindings, baseline, or upload recovery", async () => {
    const { db, indexer } = await harness(1);
    db.setCursor({ accountKey: "account", bgsp: "global", gsp: "global", remoteVersion: 0, snapshotComplete: true });
    db.upsertRemoteNode({ nid: "outside", pid: "0", path: "/Outside", name: "Outside", isDir: true,
      version: 1, mtime: 0, size: 0 });
    db.putBase("file0.md", { kind: "file", nid: "f0", size: 10, mtime: 123, hash: "hash" });
    db.enqueue({ id: "upload", kind: "upload", path: "local.md", payload: {} });
    const session = { tid: "session", endpoint: "store", ticket: "ticket", fileHash: "hash" };
    db.saveTransferSession("upload", session);
    db.confirmBinding("account");
    const base = db.getBase("file0.md"); const tasks = db.listPendingTasks();
    await indexer.update();
    expect(db.getRemoteNode("outside")).toBeUndefined();
    expect(db.getBase("file0.md")).toEqual(base); expect(db.listPendingTasks()).toEqual(tasks);
    expect(db.getTransferSession("upload")).toEqual(session);
    expect(db.isBindingConfirmed("account")).toBe(true);
    expect(db.getCursor("account")?.bgsp).toBe(directorySnapshotScope("/Bound/"));
    db.close();
  });

  it("walks nested and empty directories using string and object-map response formats", async () => {
    const { db, call, indexer } = await harness(0);
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (method, input) => {
      if (method !== "File.getList") return original(method, input);
      if (input.path === "/Bound/") return JSON.stringify({ data: { node_list: {
        child: { nid: "dir", pid: "root", name: "/Bound/目录/", type: "1" },
      }, has_next_page: "false" } });
      if (input.path === "/Bound/目录/") return { node_list: [
        { nid: "file", pid: "dir", name: "empty.md", type: 0, count_size: 0 },
        { nid: "unknown", pid: "dir", name: "unknown.pdf", type: 0 },
        { nid: "empty", pid: "dir", name: "empty", type: 1 },
      ], has_next_page: "0" };
      if (input.path === "/Bound/目录/empty/") return { node_list: [], total: "0", has_next_page: false };
      throw new Error("unexpected path");
    });
    await indexer.update();
    expect(db.getRemoteNodes()).toHaveLength(4);
    expect(db.getRemoteNode("file")).toMatchObject({ path: "/Bound/目录/empty.md", size: 0 });
    expect(db.getRemoteNode("unknown")).toMatchObject({ size: -1 });
    expect(call.mock.calls.filter(([method]) => method === "File.getList").map(([, input]) => input.path))
      .toEqual(["/Bound/", "/Bound/目录/", "/Bound/目录/empty/"]);
    db.close();
  });

  it.each(["network", "missing-list", "missing-pagination", "duplicate", "outside", "no-progress", "missing-child"])(
    "retains the complete index and cursor after %s failure", async failure => {
      const { db, call, indexer, setVersion } = await harness();
      await indexer.update(); const snapshot = db.getRemoteNodes(); const cursor = db.getCursor("account");
      setVersion("17634529471902969");
      const original = call.getMockImplementation()!;
      call.mockImplementation(async (method, input) => {
        if (method !== "File.getList") return original(method, input);
        if (failure === "network") throw new Error("network");
        if (failure === "missing-list") return { total: 0, has_next_page: false };
        if (failure === "missing-pagination") return { node_list: [] };
        if (failure === "outside") return { node_list: [{ nid: "bad", name: "/Elsewhere/a.md", type: 0 }], total: 1 };
        if (failure === "no-progress") return { node_list: [], has_next_page: true };
        if (failure === "missing-child") {
          if (input.path !== "/Bound/") throw new OpenApiError("源文件不存在", 3008);
          return { node_list: [{ nid: "child", name: "child", type: 1 }], has_next_page: false };
        }
        if (input.page === 2) return original(method, { ...input, page: 1 });
        return original(method, input);
      });
      await expect(indexer.update()).rejects.toThrow();
      expect(db.getRemoteNodes()).toEqual(snapshot); expect(db.getCursor("account")).toEqual(cursor);
      db.close();
    });

  it("restarts pagination if the account changes while reading and publishes only a stable snapshot", async () => {
    const { db, call, indexer, setVersion, nodes } = await harness(1);
    const original = call.getMockImplementation()!;
    let reads = 0;
    call.mockImplementation(async (method, input) => {
      const response = await original(method, input);
      if (method === "File.getList" && ++reads === 1) {
        nodes[0]!.name = "/Bound/renamed.md"; setVersion("17634529471902969");
      }
      return response;
    });
    await indexer.update();
    expect(reads).toBe(2);
    expect(db.getRemoteNode("f0")?.path).toBe("/Bound/renamed.md");
    db.close();
  });

  it("keeps the old snapshot if the bound directory keeps changing", async () => {
    const { db, call, indexer } = await harness(1);
    await indexer.update(); const cursor = db.getCursor("account");
    const original = call.getMockImplementation()!; let version = 0; let scan = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: String(++version) };
      const response = await original(method, input);
      if (method === "File.getList") {
        scan += 1;
        (response as { data?: { node_list?: Array<{ name?: string }> } }).data?.node_list?.forEach(node => {
          node.name = `/Bound/changed-${scan}.md`;
        });
      }
      return response;
    });
    await expect(indexer.update()).rejects.toThrow("云端文件仍在变化");
    expect(db.getCursor("account")).toEqual(cursor); expect(db.getRemoteNodes()).toHaveLength(1);
    db.close();
  });

  it("publishes a stable bound listing when only the account version keeps changing", async () => {
    const { db, call, indexer } = await harness(1);
    await indexer.update(); call.mockClear();
    const original = call.getMockImplementation()!; let version = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: String(++version) };
      return original(method, input);
    });

    await indexer.update();

    expect(call.mock.calls.filter(([method]) => method === "File.getList")).toHaveLength(2);
    expect(db.getRemoteNode("f0")?.path).toBe("/Bound/file0.md");
    expect(db.getCursor("account")?.gsp).toBe("exists:3");
    db.close();
  });

  it("compares sorted listings across different page and node orders", async () => {
    const { db, call, indexer, nodes } = await harness();
    const original = call.getMockImplementation()!; let version = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: String(++version) };
      if (Number(input.page) === 1) nodes.reverse();
      return original(method, input);
    });
    await indexer.update();
    expect(call.mock.calls.filter(([method]) => method === "File.getList")).toHaveLength(4);
    expect(db.getRemoteNodes()).toHaveLength(205);
    expect(db.getCursor("account")).toMatchObject({ gsp: "exists:3", remoteVersion: 3, snapshotComplete: true });
    db.close();
  });

  it.each(["file_hash", "count_size", "modify_time", "nv", "name", "pid", "nid"] as const)(
    "does not publish a stable signature while %s keeps changing", async field => {
      const { db, call, indexer, nodes } = await harness(1);
      await indexer.update(); const cursor = db.getCursor("account"); const snapshot = db.getRemoteNodes();
      const original = call.getMockImplementation()!; let version = 0; let scans = 0;
      call.mockImplementation(async (method, input) => {
        if (method === "User.getVersion") return { ver: String(++version) };
        const value = String(++scans);
        nodes[0]![field] = field === "name" ? `/Bound/changed-${value}.md` : value;
        return original(method, input);
      });
      await expect(indexer.update()).rejects.toThrow("云端文件仍在变化");
      expect(scans).toBe(3);
      expect(db.getCursor("account")).toEqual(cursor); expect(db.getRemoteNodes()).toEqual(snapshot);
      db.close();
    },
  );

  it.each([false, true])("includes failure identities before merging old children (failures change: %s)", async changing => {
    const { db, call, indexer } = await harness(0);
    await indexer.update();
    db.upsertRemoteNode({ nid: "old", pid: "a", path: "/Bound/a/old.md", name: "old.md",
      isDir: false, version: 1, hash: "old", size: 3, mtime: 1 });
    const snapshot = db.getRemoteNodes(); const cursor = db.getCursor("account");
    let version = 0; let scans = 0;
    call.mockImplementation(async (method, input) => {
      if (method === "User.getVersion") return { ver: String(++version) };
      if (input.path === "/Bound/") {
        scans++;
        return { node_list: [{ nid: "a", name: "a", type: 1 }, { nid: "b", name: "b", type: 1 }], total: 2 };
      }
      const failedPath = changing && scans % 2 === 0 ? "/Bound/b/" : "/Bound/a/";
      if (input.path === failedPath) throw new OpenApiError("无效的文件名", 456);
      return { node_list: [], total: 0 };
    });
    if (changing) {
      await expect(indexer.update()).rejects.toThrow("云端文件仍在变化");
      expect(scans).toBe(3);
      expect(db.getCursor("account")).toEqual(cursor); expect(db.getRemoteNodes()).toEqual(snapshot);
    } else {
      await indexer.update();
      expect(scans).toBe(2); expect(db.getRemoteNode("old")?.hash).toBe("old");
      expect(db.getCursor("account")).toMatchObject({ gsp: "exists:3", remoteVersion: 3, snapshotComplete: false });
    }
    db.close();
  });

  it("includes root existence in otherwise empty directory signatures", async () => {
    const { db, call, indexer } = await harness(0);
    let version = 0; let scans = 0;
    call.mockImplementation(async method => {
      if (method === "User.getVersion") return { ver: String(++version) };
      if (++scans % 2 === 1) throw new OpenApiError("源文件不存在", 3008);
      return { node_list: [], total: 0 };
    });
    await expect(indexer.update()).rejects.toThrow("云端文件仍在变化");
    expect(scans).toBe(3); expect(db.getCursor("account")).toBeUndefined();
    db.close();
  });

  it("stops after the current request, with no next page or partial publication", async () => {
    const { db, call } = await harness(); let stopped = false;
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (method, input) => {
      const response = await original(method, input); if (method === "File.getList") stopped = true; return response;
    });
    const indexer = new RemoteIndexer({ call } as never, db, "account", 200, { remoteRoot: "/Bound/",
      check: () => { if (stopped) throw new Error("stopped"); } });
    await expect(indexer.update()).rejects.toThrow("stopped");
    expect(call.mock.calls.filter(([method]) => method === "File.getList")).toHaveLength(1);
    expect(db.getCursor("account")).toBeUndefined(); db.close();
  });

  it("retains the previous snapshot on cancellation during staged publication and restart", async () => {
    const { SQL, db, call, indexer } = await harness();
    await indexer.update(); const cursor = db.getCursor("account");
    let stopped = false; const stage = db.stageRemoteNodes.bind(db);
    vi.spyOn(db, "stageRemoteNodes").mockImplementation(nodes => { stage(nodes); stopped = true; });
    const interrupted = new RemoteIndexer({ call } as never, db, "account", 200, { remoteRoot: "/Bound/",
      check: () => { if (stopped) throw new Error("stopped"); } });
    await expect(interrupted.rebuild()).rejects.toThrow("stopped");
    const restored = new SyncDatabase(new SQL.Database(db.export()));
    expect(restored.getRemoteNodes()).toHaveLength(205); expect(restored.getCursor("account")).toEqual(cursor);
    restored.close(); db.close();
  });

  it("queries only an exact bound prefix, treating wildcard characters literally", async () => {
    const { db } = await harness(0);
    for (const [i, path] of ["/A%_/a.md", "/Abc/b.md", "/A%_other/c.md", "/a%_/D.md"].entries()) {
      db.upsertRemoteNode({ nid: String(i), pid: "0", path, name: path.split("/").at(-1)!,
        isDir: false, version: 1, size: 1, mtime: 1 });
    }
    const paths: string[] = [];
    for await (const batch of db.remoteNodeBatches("/A%_/")) paths.push(...batch.map(node => node.path));
    expect(paths).toEqual(["/A%_/a.md", "/a%_/D.md"]); db.close();
  });
});
