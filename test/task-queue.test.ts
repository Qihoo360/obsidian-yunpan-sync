import initSqlJs from "sql.js";
import { describe, expect, it, vi } from "vitest";
import { SyncDatabase } from "../src/storage/database.js";

async function queue() {
  const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
  const raw = new SQL.Database();
  return { db: new SyncDatabase(raw), raw };
}

describe("task queue size and dependency order", () => {
  it("reuses the dependency order through a large batch of independent attachments", async () => {
    for (const count of [500, 1000, 1579, 2000]) {
      const { db } = await queue();
      db.taskBatch(() => {
        for (let i = 0; i < count; i++) db.enqueue({ id: String(i), kind: "download", path: "99_附件/" + i + ".png",
          nextRunAt: 0, payload: { remote: { kind: "file" } } });
      });
      const plans = vi.spyOn(db, "listPendingTasks");
      let drained = 0;
      for (;;) {
        const t = db.claimNextRunnableTask(0, ["upload", "download"], true);
        if (!t) break;
        db.completeTask(t.id);
        drained++;
      }
      expect(plans).toHaveBeenCalledOnce();
      expect(drained).toBe(count);
      db.close();
    }
  }, 30000);

  it("bounds ordinary history without deleting unresolved recycle receipts, pending sessions or failed tasks", async () => {
    const { db, raw } = await queue();
    db.enqueue({ id: "recycle", kind: "recycle", path: "removed", payload: {} });
    db.completeTask("recycle");
    db.enqueue({ id: "pending", kind: "upload", path: "pending", payload: {} });
    db.saveTransferSession("pending", { tid: "pending", ticket: "t", endpoint: "url", fileHash: "h" });
    db.enqueue({ id: "failed", kind: "download", path: "failed", payload: {} }); db.failTask("failed", "error");
    db.taskBatch(() => {
      for (let i = 0; i < 10000; i++) {
        const id = String(i);
        db.enqueue({ id, kind: "upload", path: "same.md", payload: { sample: "x".repeat(512) } });
        db.completeTask(id);
      }
    });
    const count = Number(raw.exec("SELECT count(*) FROM tasks WHERE state='done' AND kind!='recycle'")[0]!.values[0]![0]);
    expect(db.export().length).toBeLessThan(1024 * 1024);
    expect(count).toBeLessThanOrEqual(512);
    expect(db.getTransferSession("pending")?.tid).toBe("pending");
    expect(db.listFailedTasks().map(t => t.id)).toEqual(["failed"]);
    expect(db.removeCompletedRecycleTask("recycle")).toBe(true);
    db.close();
  }, 15000);

  it("releases nested delete dependencies in order, preserving the retry time and other selections", async () => {
    const { db } = await queue();
    for (const [path, kind, at] of [["A", "directory", 0], ["a/b", "directory", 0], ["A/B/c", "file", 7], ["D", "file", 4]] as const) {
      db.enqueue({ id: path, kind: "download", path, nextRunAt: at, payload: { remoteDeleted: true, local: { kind } } });
    }
    const ids = ["A", "a/b", "A/B/c"];
    expect(db.nextTaskTime(undefined, true, ids)).toBe(7);
    expect(db.claimNextRunnableTask(6, undefined, true, ids)).toBeUndefined();
    for (const id of [...ids].reverse()) {
      expect(db.claimNextRunnableTask(7, undefined, true, ids)?.id).toBe(id);
      expect(db.claimNextRunnableTask(7, undefined, true, ids)).toBeUndefined();
      db.completeTask(id);
    }
    expect(db.nextTaskTime(undefined, true)).toBe(4);
    expect(db.claimNextRunnableTask(7, undefined, true)?.id).toBe("D");
    db.close();
  });

  it("rebuilds after rollback, failure, retry and changes to prerequisite tasks", async () => {
    const { db } = await queue();
    db.enqueue({ id: "child", kind: "upload", path: "root/child", nextRunAt: 0, payload: {} });
    expect(db.nextTaskTime(undefined, true)).toBe(0);
    db.enqueue({ id: "parent", kind: "mkdir", path: "root", nextRunAt: 1, payload: {} });
    expect(db.nextTaskTime(undefined, true)).toBe(1);
    expect(() => db.transaction(() => {
      db.completeTask("parent");
      expect(db.nextTaskTime(undefined, true)).toBe(0);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(db.claimNextRunnableTask(1, undefined, true)?.id).toBe("parent");
    db.failTask("parent", "test");
    expect(db.claimNextRunnableTask(1, undefined, true)).toBeUndefined();
    db.retryTask("parent");
    expect(db.claimNextRunnableTask(1, undefined, true)?.id).toBe("parent");
    db.completeTask("parent");
    expect(db.claimNextRunnableTask(1, undefined, true)?.id).toBe("child");
    db.close();
  });

  it("compacts legacy history on reopen while retaining recycle receipts and stable enqueue order", async () => {
    const { db, raw } = await queue();
    for (const id of ["first", "second", "third"]) db.enqueue({ id, kind: "upload", path: id, payload: {}, nextRunAt: 3 });
    db.enqueue({ id: "recycle", kind: "recycle", path: "removed", payload: {} });
    db.completeTask("recycle");
    raw.run(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 2000)
      INSERT INTO tasks(id,kind,path,state,attempt,next_run_at,payload)
      SELECT 'old-'||n, 'upload', 'done', 'done', 0, 0, '{}' FROM numbers`);
    const SQL = await initSqlJs({ locateFile: () => "node_modules/sql.js/dist/sql-wasm.wasm" });
    const restored = new SQL.Database(db.export());
    db.close();
    const reopened = new SyncDatabase(restored);
    expect(restored.exec("SELECT count(*) FROM tasks WHERE state='done'")[0]!.values[0]![0]).toBe(257);
    expect(reopened.removeCompletedRecycleTask("recycle")).toBe(true);
    for (const id of ["first", "second", "third"]) expect(reopened.claimNextRunnableTask(3)?.id).toBe(id);
    reopened.close();
  });
});
