import type { SyncSnapshot } from "../domain/planner.js";
import type { SyncStrategy } from "../settings.js";
import type { SyncTask } from "../storage/database.js";

export interface PlannedChange {
  local?: SyncSnapshot;
  remote?: SyncSnapshot;
  base?: SyncSnapshot;
  destination?: string;
  sourcePath?: string;
  conflict?: boolean;
  remoteDeleted?: boolean;
  replacingRemote?: boolean;
  derivedFrom?: string;
  mergeTarget?: string;
  mayMerge?: boolean;
  conflictPlanned?: boolean;
  resolution?: string;
}

export function permitsTask(strategy: SyncStrategy, task: SyncTask): boolean {
  if (strategy === "two-way") return true;
  const change = (task.payload ?? {}) as PlannedChange;
  if (change.conflict || change.mergeTarget) return false;
  const localWrite = task.kind === "download" || task.kind === "local-rename";
  return strategy.startsWith("receive-") === localWrite;
}

export function requiresExplicitReview(task: SyncTask): boolean {
  const change = (task.payload ?? {}) as PlannedChange;
  if (change.conflict || change.remoteDeleted || change.mergeTarget) return true;
  switch (task.kind) {
    case "mkdir":
    case "upload": return Boolean(change.remote);
    case "download": return Boolean(change.local);
    default: return true;
  }
}

// Removing a child from a recursive deletion must also disarm its ancestors.
// A conflict and its conditional writes are one decision even for non-UI callers.
export function authorizedSelection(tasks: readonly SyncTask[], selected: ReadonlySet<string>): Set<string> {
  const accepted = new Set(selected);
  const children = new Map<string, string[]>();
  const parents = new Map(tasks.map(task => [task.id, task]));
  const deletes = new Map<string, string>();
  const creates = new Map<string, string>();
  const key = (path: string) => path.normalize("NFC").toLocaleLowerCase("en-US");
  for (const task of tasks) {
    const change = (task.payload ?? {}) as PlannedChange;
    if (change.remoteDeleted && !change.conflict && change.local?.kind === "directory") deletes.set(key(task.path), task.id);
    if (task.kind === "mkdir" || (task.kind === "download" && change.remote?.kind === "directory")) {
      creates.set(key(task.path), task.id);
    }
    if (change.derivedFrom) {
      const group = children.get(change.derivedFrom) ?? [];
      group.push(task.id);
      children.set(change.derivedFrom, group);
    }
  }
  // An unchecked directory cannot be implicitly created or replaced by a
  // selected descendant's ensureFolder / is_createdir call.
  if (creates.size) for (const task of tasks) {
    let path = key(task.path);
    while (path.includes("/")) {
      path = path.slice(0, path.lastIndexOf("/"));
      const owner = creates.get(path);
      if (owner) {
        const group = children.get(owner) ?? [];
        group.push(task.id);
        children.set(owner, group);
        break;
      }
    }
  }
  const rejected = tasks.filter(task => !selected.has(task.id)).map(task => task.id);
  const reject = (id?: string) => { if (id && accepted.delete(id)) rejected.push(id); };
  for (let i = 0; i < rejected.length; i++) {
    const task = parents.get(rejected[i]!)!;
    const parent = (task.payload as PlannedChange).derivedFrom;
    if (parent && (parents.get(parent)?.payload as PlannedChange | undefined)?.conflict) reject(parent);
    for (const child of children.get(task.id) ?? []) reject(child);
    if (deletes.size) {
      let path = key(task.path);
      while (path.includes("/")) {
        path = path.slice(0, path.lastIndexOf("/"));
        reject(deletes.get(path));
      }
    }
  }
  return accepted;
}

/** A single retry includes the original path, its prerequisite directories,
 * and any linked steps required to finish the same rename or conflict. */
export function retrySelection(tasks: readonly SyncTask[], target: Pick<SyncTask, "id" | "path">): SyncTask[] {
  const key = (path: string) => path.normalize("NFC").toLocaleLowerCase("en-US");
  const root = key(target.path);
  const allowed = new Set<string>();
  const owners = new Map<string, string>();
  const children = new Map<string, SyncTask[]>();
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const task of tasks) {
    const change = task.payload as PlannedChange;
    if (task.kind === "mkdir" || (task.kind === "download" && change.remote?.kind === "directory")) owners.set(key(task.path), task.id);
    if (change.derivedFrom) {
      const group = children.get(change.derivedFrom) ?? [];
      group.push(task);
      children.set(change.derivedFrom, group);
    }
    const path = key(task.path);
    if (!root || task.id === target.id || path === root || path.startsWith(root + "/")) allowed.add(task.id);
  }
  for (const id of allowed) {
    const task = byId.get(id);
    if (!task) continue;
    const parent = (task.payload as PlannedChange).derivedFrom;
    if (parent) allowed.add(parent);
    for (const child of children.get(id) ?? []) allowed.add(child.id);
    let path = key(task.path);
    while (path.includes("/")) {
      path = path.slice(0, path.lastIndexOf("/"));
      const owner = owners.get(path);
      if (owner) allowed.add(owner);
    }
  }
  return tasks.filter(task => allowed.has(task.id));
}
