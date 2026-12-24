import type { ConflictStrategy, SyncStrategy } from "../settings.js";

export interface SyncSnapshot {
  hash?: string;
  size: number;
  mtime: number;
  kind: "file" | "directory";
  nid?: string;
  version?: number;
}

export type SyncAction =
  | "none"
  | "upload"
  | "download"
  | "conflict"
  | "delete-local"
  | "delete-remote"
  | "drop-base";

export type SyncResolution = "clean-merge" | "merge-with-markers" | "local-wins" | "remote-wins" | "preserve-conflict";

export interface PlannerOptions {
  syncStrategy?: SyncStrategy;
  conflictStrategy?: ConflictStrategy;
}

export interface SyncDecision {
  action: SyncAction;
  reason: string;
  resolution?: SyncResolution;
}

export function snapshotsEqual(left: SyncSnapshot | undefined, right: SyncSnapshot | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return left === right;
  if (left.kind === "directory") return true;
  if (left.hash && right.hash) return left.hash.toLowerCase() === right.hash.toLowerCase();
  return left.size === right.size && left.mtime === right.mtime;
}

function conflict(strategy: ConflictStrategy, reason: string): SyncDecision {
  return { action: "conflict", reason, resolution: strategy === "clean-merge" ? "clean-merge" : strategy };
}

function twoWay(base: SyncSnapshot | undefined, local: SyncSnapshot | undefined, remote: SyncSnapshot | undefined,
  strategy: ConflictStrategy): SyncDecision {
  if (!base) {
    if (local && remote) return snapshotsEqual(local, remote)
      ? { action: "none", reason: "Both sides contain the same untracked item" }
      : conflict(strategy, "Both sides independently created the path");
    if (local) return { action: "upload", reason: "Local item is new" };
    if (remote) return { action: "download", reason: "Remote item is new" };
    return { action: "none", reason: "Path does not exist" };
  }
  if (!local && !remote) return { action: "drop-base", reason: "Both sides deleted the item" };
  if (!local && remote) return snapshotsEqual(base, remote)
    ? { action: "delete-remote", reason: "Local item was deleted" }
    : conflict(strategy, "Local deletion conflicts with a remote modification");
  if (local && !remote) return snapshotsEqual(base, local)
    ? { action: "delete-local", reason: "Remote item was deleted" }
    : conflict(strategy, "Remote deletion conflicts with a local modification");
  if (local && remote && local.kind !== remote.kind) return conflict(strategy, "Local and remote object types differ");
  const localChanged = !snapshotsEqual(base, local);
  const remoteChanged = !snapshotsEqual(base, remote);
  if (!localChanged && !remoteChanged) return { action: "none", reason: "Path is unchanged" };
  if (localChanged && !remoteChanged) return { action: "upload", reason: "Only local changed" };
  if (!localChanged && remoteChanged) return { action: "download", reason: "Only remote changed" };
  if (snapshotsEqual(local, remote)) return { action: "none", reason: "Both sides changed to the same content" };
  return conflict(strategy, "Both sides changed");
}

/** Plans one path. The optional options preserve the old three-way API for callers and old tasks. */
export function planThreeWay(base: SyncSnapshot | undefined, local: SyncSnapshot | undefined,
  remote: SyncSnapshot | undefined, options: PlannerOptions = {}): SyncDecision {
  const syncStrategy = options.syncStrategy ?? "two-way";
  const conflictStrategy = options.conflictStrategy ?? "clean-merge";
  if (syncStrategy === "two-way") return twoWay(base, local, remote, conflictStrategy);

  const forceSend = syncStrategy === "send-only-overwrite-remote";
  const forceReceive = syncStrategy === "receive-only-restore-local";
  if (forceSend) {
    if (!local && remote) return { action: "delete-remote", reason: "Local tree is authoritative" };
    if (local && !remote) return { action: "upload", reason: "Local tree is authoritative" };
    if (!local && !remote) return { action: "drop-base", reason: "Both sides deleted the item" };
    if (local && remote && local.kind !== remote.kind) return { action: "upload", reason: "Local type replaces remote type" };
    return snapshotsEqual(local, remote) ? { action: "none", reason: "Authoritative local state is already remote" }
      : { action: "upload", reason: "Local tree overwrites remote state" };
  }
  if (forceReceive) {
    if (local && !remote) return { action: "delete-local", reason: "Remote tree is authoritative" };
    if (!local && remote) return { action: "download", reason: "Remote tree is authoritative" };
    if (!local && !remote) return { action: "drop-base", reason: "Both sides deleted the item" };
    if (local && remote && local.kind !== remote.kind) return { action: "download", reason: "Remote type replaces local type" };
    return snapshotsEqual(local, remote) ? { action: "none", reason: "Authoritative remote state is already local" }
      : { action: "download", reason: "Remote tree restores local state" };
  }

  // Strict one-way modes ignore changes that originate only on the other side.
  if (syncStrategy === "send-only") {
    if (!base) return local && !remote ? { action: "upload", reason: "Local item is new" }
      : local && remote ? (snapshotsEqual(local, remote) ? { action: "none", reason: "Both sides contain the same item" }
        : conflict(conflictStrategy, "Both sides independently created the path"))
      : { action: "none", reason: "Remote-only item is ignored by send-only mode" };
    if (!local && !remote) return { action: "drop-base", reason: "Both sides deleted the item" };
    if (!local && remote) return snapshotsEqual(base, remote)
      ? { action: "delete-remote", reason: "Local deletion is sent to remote" }
      : conflict(conflictStrategy, "Local deletion conflicts with a remote modification");
    if (local && !remote) return { action: "upload", reason: "Local state recreates the remote item" };
    if (local && remote && local.kind !== remote.kind) return conflict(conflictStrategy, "Local and remote object types differ");
    const localChanged = !snapshotsEqual(base, local);
    const remoteChanged = !snapshotsEqual(base, remote);
    if (localChanged && !remoteChanged) return { action: "upload", reason: "Only local changed" };
    if (localChanged && remoteChanged && !snapshotsEqual(local, remote)) return conflict(conflictStrategy, "Both sides changed");
    return { action: "none", reason: "Remote-only change is ignored by send-only mode" };
  }

  if (!base) return remote && !local ? { action: "download", reason: "Remote item is new" }
    : local && remote ? (snapshotsEqual(local, remote) ? { action: "none", reason: "Both sides contain the same item" }
      : conflict(conflictStrategy, "Both sides independently created the path"))
    : { action: "none", reason: "Local-only item is ignored by receive-only mode" };
  if (!local && !remote) return { action: "drop-base", reason: "Both sides deleted the item" };
  if (!local && remote) return { action: "download", reason: "Remote state recreates the local item" };
  if (local && !remote) return snapshotsEqual(base, local)
    ? { action: "delete-local", reason: "Remote deletion is received locally" }
    : conflict(conflictStrategy, "Remote deletion conflicts with a local modification");
  if (local && remote && local.kind !== remote.kind) return conflict(conflictStrategy, "Local and remote object types differ");
  const localChanged = !snapshotsEqual(base, local);
  const remoteChanged = !snapshotsEqual(base, remote);
  if (remoteChanged && !localChanged) return { action: "download", reason: "Only remote changed" };
  if (localChanged && remoteChanged && !snapshotsEqual(local, remote)) return conflict(conflictStrategy, "Both sides changed");
  return { action: "none", reason: "Local-only change is ignored by receive-only mode" };
}
