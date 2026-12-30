import type { DataAdapter } from "obsidian";
import { desktopFile } from "../transfer/file-io.js";
import { StorageError } from "./errors.js";

export interface SnapshotFiles {
  path: string;
  read(path: string, limit?: number): Promise<Uint8Array | undefined>;
  rename(from: string, to: string): Promise<void>;
  check(optional?: boolean): Promise<void>;
  discard(): Promise<void>;
  replace(bytes: Uint8Array, checkPeer?: () => Promise<void>): Promise<void>;
}

export async function snapshotFiles(adapter: DataAdapter, path: string, suffix: "" | ".progress" = ""): Promise<SnapshotFiles> {
  const desktop = await desktopFile(adapter, path);
  if (!desktop) return adapterFiles(adapter, path + suffix);

  const { fs, paths } = desktop;
  const target = desktop.target + suffix;
  const temporary = target + ".tmp";
  // Only ENOENT means a missing snapshot. In particular, never replace an
  // inaccessible database or follow a link outside the validated parent.
  async function fileInfo(file: string) {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) throw new Error("Expected a regular database file");
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  type FileInfo = Awaited<ReturnType<typeof fileInfo>>;
  function unchanged(before: FileInfo, after: FileInfo): boolean {
    if (!before || !after) return before === after;
    return before.dev === after.dev && before.ino === after.ino &&
      before.size === after.size && before.mtimeMs === after.mtimeMs;
  }
  const observed = new Map<string, FileInfo>();
  async function checkUnchanged(file: string) {
    if (!unchanged(observed.get(file), await fileInfo(file))) {
      throw new StorageError("changed", "Database changed since it was opened");
    }
  }

  let leftover = await fileInfo(temporary);
  async function check() {
    await checkUnchanged(target);
    // Only discard a leftover seen at startup, after recovery has selected
    // a valid database. A new temp file may belong to another writer.
    if (leftover) {
      const current = await fileInfo(temporary);
      if (unchanged(leftover, current)) await fs.unlink(temporary);
      leftover = undefined;
    }
  }
  return {
    path: target,
    check,
    async discard() {
      await checkUnchanged(target);
      if (observed.get(target)) await fs.unlink(target);
      observed.set(target, undefined);
    },
    async read(file, limit) {
      const info = await fileInfo(file);
      observed.set(file, info);
      if (!info) return undefined;
      if (limit && info.size > limit) return new Uint8Array();
      const bytes = await fs.readFile(file);
      await checkUnchanged(file);
      return bytes;
    },
    async rename(from, to) {
      await checkUnchanged(from);
      await checkUnchanged(to);
      await fs.rename(from, to);
      observed.set(to, observed.get(from));
      observed.delete(from);
      if (from === temporary) leftover = undefined;
    },
    async replace(bytes, checkPeer) {
      await check();
      if (fs.statfs) {
        const space = await fs.statfs(paths.dirname(target)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOSYS" && error.code !== "ENOTSUP") throw error;
        });
        if (space && space.bavail * space.bsize < bytes.byteLength) {
          throw new StorageError("space", "ENOSPC");
        }
      }
      const handle = await fs.open(temporary, "wx", 0o600);
      let owned: FileInfo;
      try {
        try {
          owned = await handle.stat();
          await handle.writeFile(bytes);
          if ((await handle.stat()).size !== bytes.byteLength) throw new Error("Incomplete database snapshot");
          await handle.sync();
        } finally {
          await handle.close();
        }
        const ready = await fileInfo(temporary);
        if (!ready || ready.ino !== owned.ino || ready.dev !== owned.dev || ready.size !== bytes.byteLength) {
          throw new StorageError("changed", "Database temporary file changed during save");
        }
        await checkPeer?.();
        await checkUnchanged(target);
        // Same-directory replacement keeps the last committed file in place
        // until the complete new file can take its name, including on Windows.
        await fs.rename(temporary, target);
        observed.set(target, ready);
      } catch (error) {
        const current = await fileInfo(temporary).catch(() => undefined);
        if (owned && current?.ino === owned.ino && current.dev === owned.dev) {
          await fs.unlink(temporary).catch(() => undefined);
        }
        throw error;
      }
    },
  };
}

function adapterFiles(adapter: DataAdapter, path: string): SnapshotFiles {
  const temporary = path + ".tmp";
  const backup = path + ".backup";
  const exists = (name: string) => adapter.exists(name, false);
  let rollbackPending = false;
  return {
    path,
    async check(optional) {
      if (!optional && !await exists(path)) throw new StorageError("changed", "Database disappeared since it was opened");
    },
    async discard() {
      if (await exists(path)) await adapter.remove(path);
      if (await exists(backup)) await adapter.remove(backup);
      rollbackPending = false;
    },
    async read(file, limit) {
      if (!await exists(file)) return undefined;
      if (limit && ((await adapter.stat(file))?.size ?? 0) > limit) return new Uint8Array();
      return new Uint8Array(await adapter.readBinary(file));
    },
    rename: (from, to) => adapter.rename(from, to),
    async replace(bytes) {
      // An explicit retry can finish a previous rollback once the adapter has
      // released the lock. Only restore a backup moved by this writer.
      if (rollbackPending) {
        if (await exists(path)) throw new StorageError("changed", "Database appeared during rollback");
        try { await adapter.rename(backup, path); }
        catch (error) { throw new StorageError("save", new Error("Database recovery required", { cause: error })); }
        rollbackPending = false;
      }
      const existed = await exists(path);
      // A previous rollback may itself have failed. Never delete the sole backup.
      if (!existed && await exists(backup)) throw new Error("Database recovery required");
      let moved = false;
      try {
        await adapter.writeBinary(temporary, new Uint8Array(bytes).buffer);
        const stat = await adapter.stat(temporary);
        if (stat?.type !== "file" || stat.size !== bytes.byteLength) throw new Error("Incomplete database snapshot");
        if (existed) {
          if (await exists(backup)) await adapter.remove(backup);
          await adapter.rename(path, backup);
          moved = true;
        }
        await adapter.rename(temporary, path);
      } catch (error) {
        if (moved) {
          try { if (!await exists(path)) await adapter.rename(backup, path); }
          catch { rollbackPending = true; }
        }
        try { if (await exists(temporary)) await adapter.remove(temporary); }
        catch { /* Preserve the original write error. */ }
        throw error;
      }
      // The new snapshot is committed. Cleanup failure must not replay a task.
      if (moved) await adapter.remove(backup).catch(() => undefined);
    },
  };
}
