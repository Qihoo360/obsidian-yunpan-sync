import type { SyncSnapshot } from "../domain/planner.js";
import { joinRemotePath } from "../domain/paths.js";
import type { RemoteNode, SyncDatabase, SyncTask } from "../storage/database.js";
import type { RemoteIndexer } from "./remote-indexer.js";
import type { PlannedChange } from "./task-policy.js";

function key(name: string): string { return name.normalize("NFC").toLocaleLowerCase("en-US"); }

function matches(node: RemoteNode | undefined, expected: SyncSnapshot): boolean {
  return !!node && node.nid === expected.nid && node.isDir === (expected.kind === "directory") &&
    (expected.version === undefined || node.version === expected.version) &&
    node.size === expected.size && node.mtime === expected.mtime &&
    node.hash?.toLowerCase() === expected.hash?.toLowerCase();
}

/** File.syncRecycle and Sync.addFile address paths. Compare the object at that
 * path with the reviewed snapshot as close to dispatch as the API allows. */
export class RemoteVerification {
  constructor(private readonly indexer: RemoteIndexer, private readonly db: SyncDatabase, private readonly root: string) {}

  private async lookup(path: string): Promise<RemoteNode | null | undefined> {
    const full = joinRemotePath(this.root, path);
    const offset = full.lastIndexOf("/") + 1;
    const siblings = await this.indexer.currentChildren(full.slice(0, offset));
    if (!siblings) return undefined;
    return siblings.get(key(full.slice(offset))) ?? null;
  }

  async replacement(path: string, kind: SyncSnapshot["kind"], nid?: string, hash?: string): Promise<RemoteNode | undefined> {
    const node = await this.lookup(path);
    if (node && node.isDir === (kind === "directory") && (!nid || node.nid === nid) &&
      (!hash || !node.hash || node.hash.toLowerCase() === hash.toLowerCase())) return node;
  }

  async current(path: string, expected: SyncSnapshot | undefined, recursive = false): Promise<boolean> {
    const node = await this.lookup(path);
    if (node === undefined) return false;
    if (!expected) return !node;
    if (!node || !matches(node, expected)) return false;
    return !recursive || !node.isDir || this.unchangedTree(node);
  }

  private async unchangedTree(root: RemoteNode): Promise<boolean> {
    const prefix = root.path + "/";
    const expected = new Map<string, RemoteNode>();
    for await (const batch of this.db.remoteNodeBatches(prefix)) {
      for (const child of batch) expected.set(child.nid, child);
    }
    const parents = [root];
    for (const parent of parents) {
      const children = await this.indexer.currentChildren(parent.path + "/");
      if (!children) return false;
      for (const node of children.values()) {
        const old = expected.get(node.nid);
        if (!old || old.path !== node.path || !matches(node, { ...old, kind: old.isDir ? "directory" : "file" })) return false;
        expected.delete(node.nid);
        if (node.isDir) parents.push(node);
      }
    }
    return expected.size === 0;
  }

  /** Missing names have no node/version. When the account changes during the
   * preview, check the highest missing path of each branch again. */
  async changedMissingPaths(tasks: readonly SyncTask[], cursor?: string): Promise<string[]> {
    const missing = new Set<string>();
    for (const task of tasks) {
      const change = task.payload as PlannedChange;
      if (!change.remote && !change.derivedFrom && (task.kind === "upload" || task.kind === "mkdir" || change.remoteDeleted)) {
        missing.add(task.path);
      }
    }
    if (!missing.size) return [];
    const version = await this.indexer.directoryVersion();
    if (cursor === "exists:" + version || cursor === "missing:" + version) return [];
    const changed: string[] = [];
    const parents = new Map<string, string[]>();
    for (const path of missing) {
      const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
      if (missing.has(parent)) continue;
      const group = parents.get(parent) ?? [];
      group.push(path);
      parents.set(parent, group);
    }
    for (const [parent, paths] of parents) {
      const children = await this.indexer.currentChildren(joinRemotePath(this.root, parent).replace(/\/+$/, "") + "/");
      for (const path of paths) {
        if (!children || children.has(key(path.slice(path.lastIndexOf("/") + 1)))) changed.push(path);
      }
    }
    return changed;
  }
}
