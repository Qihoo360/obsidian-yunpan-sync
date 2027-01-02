import type { SyncTask, TaskKind } from "./database.js";

interface ReadyTask { id: string; at: number; position: number }
type Change = { derivedFrom?: string; remote?: { kind: string }; local?: { kind: string }; conflict?: boolean; remoteDeleted?: boolean };

function key(path: string): string { return path.normalize("NFC").toLocaleLowerCase("en-US"); }
function earlier(a: ReadyTask, b: ReadyTask): boolean {
  return a.at < b.at || (a.at === b.at && a.position < b.position);
}

/** One dependency graph per runnable selection. SQLite remains authoritative
 * for every claim. Changes to task definitions, filters or retries invalidate
 * this disposable ordering, while a completion only releases its dependents. */
export class TaskOrder {
  private readonly ready: ReadyTask[] = [];
  private readonly blocked = new Map<string, { task: ReadyTask; count: number }>();
  private readonly dependents = new Map<string, Set<string>>();
  private readonly kinds: string;

  constructor(tasks: SyncTask[], kinds: readonly TaskKind[] | undefined, private readonly dependencies: boolean,
    private readonly ids?: readonly string[]) {
    this.kinds = kinds?.join(",") ?? "";
    const selected = ids && new Set(ids);
    const pending = new Set<string>();
    const remoteFolders = new Map<string, string>();
    const localFolders = new Map<string, string>();
    const removals = new Map<string, string>();
    const eligible = new Map<string, ReadyTask>();
    for (const [position, task] of tasks.entries()) {
      pending.add(task.id);
      if ((task.state === "retry" || task.state === "queued") &&
        (!kinds?.length || kinds.includes(task.kind)) && (!selected || selected.has(task.id))) {
        eligible.set(task.id, { id: task.id, at: task.nextRunAt, position });
      }
      if (!dependencies) continue;
      const change = task.payload as Change;
      if (task.kind === "mkdir") remoteFolders.set(key(task.path), task.id);
      if (task.kind === "download") {
        if (change?.remote?.kind === "directory") localFolders.set(key(task.path), task.id);
        if (change?.remoteDeleted && !change.conflict && change.local?.kind === "directory") removals.set(key(task.path), task.id);
      }
    }
    const waitFor = (id: string | undefined, parent: string | undefined) => {
      if (!parent || !id || id === parent || !eligible.has(id) || !pending.has(parent)) return;
      const children = this.dependents.get(parent) ?? new Set<string>();
      if (children.has(id)) return;
      children.add(id);
      this.dependents.set(parent, children);
      const entry = this.blocked.get(id) ?? { task: eligible.get(id)!, count: 0 };
      entry.count++;
      this.blocked.set(id, entry);
    };
    if (dependencies) for (const task of tasks) {
      waitFor(task.id, (task.payload as Change)?.derivedFrom);
      const local = task.kind === "download";
      if (!local && task.kind !== "mkdir" && task.kind !== "upload") continue;
      const folders = local ? localFolders : remoteFolders;
      if (!folders.size && (!local || !removals.size)) continue;
      let path = key(task.path);
      while (path.includes("/")) {
        path = path.slice(0, path.lastIndexOf("/"));
        waitFor(task.id, folders.get(path));
        if (local) waitFor(removals.get(path), task.id);
      }
    }
    for (const task of eligible.values()) if (!this.blocked.has(task.id)) this.push(task);
  }

  matches(kinds: readonly TaskKind[] | undefined, dependencies: boolean, ids?: readonly string[]): boolean {
    return dependencies === this.dependencies && this.ids === ids && this.kinds === (kinds?.join(",") ?? "");
  }

  blockedIds(): string[] { return [...this.blocked.keys()]; }
  nextTime(): number | undefined { return this.ready[0]?.at; }

  complete(id: string): void {
    for (const child of this.dependents.get(id) ?? []) {
      const entry = this.blocked.get(child)!;
      if (--entry.count === 0) {
        this.blocked.delete(child);
        this.push(entry.task);
      }
    }
    this.dependents.delete(id);
  }

  // Stable min-heap ordered by retry time and the original SQLite row order.
  private push(task: ReadyTask): void {
    let i = this.ready.length;
    while (i) {
      const parent = (i - 1) >> 1;
      if (!earlier(task, this.ready[parent]!)) break;
      this.ready[i] = this.ready[parent]!;
      i = parent;
    }
    this.ready[i] = task;
  }

  take(now: number): string | undefined {
    const first = this.ready[0];
    if (!first || first.at > now) return;
    const last = this.ready.pop()!;
    if (this.ready.length) {
      let i = 0;
      for (let child = 1; child < this.ready.length; child = 2 * i + 1) {
        if (child + 1 < this.ready.length && earlier(this.ready[child + 1]!, this.ready[child]!)) child++;
        if (!earlier(this.ready[child]!, last)) break;
        this.ready[i] = this.ready[child]!;
        i = child;
      }
      this.ready[i] = last;
    }
    return first.id;
  }
}
