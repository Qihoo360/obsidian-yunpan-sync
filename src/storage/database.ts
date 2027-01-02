import { TaskOrder } from "./task-order.js";
import type { BindParams, Database, Statement } from "sql.js";
import type { SyncSnapshot } from "../domain/planner.js";
import { normalizeVaultPath } from "../domain/paths.js";
import { isMergeBase, mayStoreMergeBase } from "../domain/text-merge.js";

export const DATABASE_VERSION = 2;
export const BLOCK_BATCH_SIZE = 8;

export type TransferBlock =
  | { kind: "upload"; taskId: string; index: number }
  | { kind: "download"; taskId: string; index: number; hash: string; size: number };
export interface ScanSummary { at: number; diagnostics: unknown }
export interface DatabaseRevision { epoch: string; changes: number }
export type Checkpoint = (mode?: "block") => Promise<void>;

export interface SyncCursor {
  accountKey: string;
  bgsp?: string;
  gsp?: string;
  remoteVersion: number;
  snapshotComplete: boolean;
}

export interface RemoteNode {
  nid: string;
  pid: string;
  path: string;
  name: string;
  isDir: boolean;
  version: number;
  hash?: string;
  size: number;
  mtime: number;
  status?: number;
}

export type TaskKind = "mkdir" | "recycle" | "rename" | "move" | "local-rename" | "upload" | "download";
export type TaskState = "queued" | "running" | "retry" | "done" | "failed";

export interface NewSyncTask {
  id: string;
  kind: TaskKind;
  path: string;
  nid?: string;
  payload: unknown;
  expectedLocalHash?: string;
  expectedRemoteVersion?: number;
  nextRunAt?: number;
}

export interface SyncTask extends NewSyncTask {
  state: TaskState;
  attempt: number;
  nextRunAt: number;
  lastError?: string;
}

export interface ConflictMetadata {
  sourcePath?: string;
  kind?: "file" | "directory";
  deviceName?: string;
  namedAt?: number;
  nameShortened?: boolean;
}

export interface SyncConflict extends ConflictMetadata {
  id: number;
  originalPath: string;
  conflictPath: string;
  createdAt: number;
}

export interface DownloadState { taskId: string; binding: string; identity: string }

function rowObject<T>(db: Database, sql: string, params: BindParams): T | undefined {
  const statement = db.prepare(sql);
  try {
    statement.bind(params);
    return statement.step() ? statement.getAsObject() as T : undefined;
  } finally {
    statement.free();
  }
}

export class SyncDatabase {
  private exports = 0;
  private scanChanges = 0;
  private blocks: TransferBlock[] = [];
  readonly initialRevision: DatabaseRevision;
  private transactionDepth = 0;
  private taskOrder?: TaskOrder;
  private completedSinceTrim = 0;
  private enqueueLookup?: Statement;
  private enqueueInsert?: Statement;
  

  constructor(private readonly db: Database) {
    this.initialRevision = this.revision();
    this.migrate();
  }

  // total_changes includes prepared statements and rolled-back writes (a
  // conservative extra save). DDL and migrations also need their own counters.
  revision(): DatabaseRevision {
    const [changes, schema, version] = this.db.exec(
      "SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version), (SELECT user_version FROM pragma_user_version)",
    )[0]!.values[0]!;
    return { epoch: `${this.exports}/${schema}/${version}`, changes: Number(changes) };
  }

  // A progress journal may carry either verified block receipts or scan
  // statistics. Always bind it to one exact snapshot, even after a restart.
  rotateProgressKey(): void {
    this.db.run("DELETE FROM sync_state WHERE key GLOB 'progress/*'");
    this.db.run("INSERT INTO sync_state(key,value) VALUES(?,1)", ["progress/" + crypto.randomUUID()]);
  }

  recordScanSummary(summary: ScanSummary): void {
    this.transaction(() => {
      this.saveDiagnostics(summary.diagnostics);
      this.setLastSuccessfulSync(summary.at);
    });
    // Each statement above writes one row. A mixed change, migration or
    // rollback must fall through to a regular snapshot in DatabasePersistence.
    this.scanChanges += 2;
  }

  pendingScanSummary(changes: number): ScanSummary | undefined {
    if (!changes || changes !== this.scanChanges) return undefined;
    const at = this.getLastSuccessfulSync();
    const diagnostics = this.getDiagnostics();
    if (at !== undefined && diagnostics) return { at, diagnostics };
  }

  progressKey(): string | undefined {
    const key = this.db.exec("SELECT key FROM sync_state WHERE key GLOB 'progress/*' LIMIT 1")[0]?.values[0]?.[0];
    return typeof key === "string" ? key : undefined;
  }

  // Limit retained information even when the database is used without a
  // persistence layer. Only the first seven changes can be journaled.
  pendingBlocks(): readonly TransferBlock[] { return this.blocks.slice(); }

  hasBlockSession(block: TransferBlock): boolean {
    const sql = block.kind === "upload"
      ? "SELECT 1 FROM transfer_state WHERE task_id=? AND tid<>'' AND COALESCE(final_ticket,'')=''"
      : "SELECT 1 FROM download_state WHERE task_id=?";
    return this.db.exec(sql, [block.taskId]).length > 0;
  }

  private migrate(): void {
    this.db.run(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS cursors (
        account_key TEXT PRIMARY KEY, bgsp TEXT, gsp TEXT, remote_version INTEGER NOT NULL,
        snapshot_complete INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS remote_nodes (
        nid TEXT PRIMARY KEY, pid TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
        is_dir INTEGER NOT NULL, version INTEGER NOT NULL, hash TEXT, size INTEGER NOT NULL,
        mtime INTEGER NOT NULL, status INTEGER
      );
      CREATE INDEX IF NOT EXISTS remote_nodes_path ON remote_nodes(path);
      CREATE TABLE IF NOT EXISTS sync_base (
        path TEXT PRIMARY KEY, nid TEXT, hash TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
        kind TEXT NOT NULL, version INTEGER
      );
      CREATE TABLE IF NOT EXISTS sync_base_content (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, content BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, path TEXT NOT NULL, nid TEXT, state TEXT NOT NULL,
        expected_local_hash TEXT, expected_remote_version INTEGER, attempt INTEGER NOT NULL,
        next_run_at INTEGER NOT NULL, payload TEXT NOT NULL, last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS tasks_runnable ON tasks(state, next_run_at);
      CREATE INDEX IF NOT EXISTS tasks_kind_path_state ON tasks(kind,path,state);
      CREATE TABLE IF NOT EXISTS suppressions (
        path TEXT PRIMARY KEY, operation TEXT NOT NULL, expected_hash TEXT, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transfer_state (
        task_id TEXT PRIMARY KEY, tid TEXT NOT NULL, endpoint TEXT NOT NULL, ticket TEXT NOT NULL,
        file_hash TEXT NOT NULL, final_ticket TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transfer_blocks (
        task_id TEXT NOT NULL, block_index INTEGER NOT NULL, completed INTEGER NOT NULL,
        PRIMARY KEY(task_id, block_index)
      );
      CREATE TABLE IF NOT EXISTS conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, original_path TEXT NOT NULL, conflict_path TEXT NOT NULL,
        created_at INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS confirmed_bindings (
        account_key TEXT PRIMARY KEY, confirmed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_review (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS sync_diagnostics (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS download_state (task_id TEXT PRIMARY KEY,binding TEXT NOT NULL,identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS download_blocks (task_id TEXT NOT NULL,block_index INTEGER NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,
        PRIMARY KEY(task_id,block_index));
    `);
    this.db.run("DROP TABLE IF EXISTS remote_nodes_staging");
    const schemaVersion = Number(this.db.exec("PRAGMA user_version")[0]?.values[0]?.[0] ?? 0);
    if (schemaVersion < 1) {
      this.db.run(`
        BEGIN IMMEDIATE;
        CREATE TABLE remote_nodes_v1 (
          nid TEXT PRIMARY KEY, pid TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
          is_dir INTEGER NOT NULL, version INTEGER NOT NULL, hash TEXT, size INTEGER NOT NULL,
          mtime INTEGER NOT NULL, status INTEGER
        );
        INSERT INTO remote_nodes_v1(nid,pid,path,name,is_dir,version,hash,size,mtime,status)
          SELECT nid,pid,path,name,is_dir,version,hash,size,mtime,status FROM remote_nodes;
        DROP TABLE remote_nodes;
        ALTER TABLE remote_nodes_v1 RENAME TO remote_nodes;
        CREATE INDEX remote_nodes_path ON remote_nodes(path);
        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    if (schemaVersion < 2) {
      // A restored SQLite dump can contain the v2 column but lack user_version.
      this.transaction(() => {
        const columns = this.db.exec("PRAGMA table_info(conflicts)")[0]?.values ?? [];
        if (!columns.some(column => column[1] === "metadata")) {
          this.db.run("ALTER TABLE conflicts ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
        }
        this.db.run("PRAGMA user_version = 2");
      });
    }
    this.db.run("CREATE INDEX IF NOT EXISTS remote_nodes_path_nocase ON remote_nodes(path COLLATE NOCASE)");
    this.db.run("CREATE INDEX IF NOT EXISTS sync_base_content_nocase ON sync_base_content(path COLLATE NOCASE)");
    this.pruneLegacyMergeBases();
    if (this.trimOrdinaryHistory() > 512) this.db.run("VACUUM");
    // Preserve the previous successful time before retiring legacy storage.
    if (this.db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='logs'").length) {
      this.db.run("INSERT OR IGNORE INTO sync_state(key,value) SELECT 'last_success',MAX(at) FROM logs WHERE level='info' AND phase='idle' AND message IN ('同步完成','已是最新') HAVING MAX(at) IS NOT NULL");
      this.db.run("DROP TABLE logs");
    }
  }

  // Older versions stored whole attachments in every SQLite snapshot. Keep
  // the schema compatible and compact only once, before the next atomic save.
  private pruneLegacyMergeBases(): void {
    if (this.db.exec("SELECT 1 FROM sync_state WHERE key='text_bases_v1'").length) return;
    const rows = this.db.exec("SELECT rowid,path,length(content) FROM sync_base_content")[0]?.values ?? [];
    let removed = false;
    this.transaction(() => {
      for (const [id, path, size] of rows) {
        // Don't materialize old binary BLOBs or hold multiple text files in JS.
        if (mayStoreMergeBase(String(path), Number(size))) {
          const bytes = this.db.exec("SELECT content FROM sync_base_content WHERE rowid=?", [Number(id)])[0]?.values[0]?.[0];
          if (bytes instanceof Uint8Array && isMergeBase(String(path), bytes)) continue;
        }
        this.db.run("DELETE FROM sync_base_content WHERE rowid=?", [Number(id)]);
        removed = true;
      }
      this.db.run("INSERT INTO sync_state VALUES('text_bases_v1',1)");
    });
    if (removed) this.db.run("VACUUM");
  }

  transaction<T>(work: () => T): T {
    const outermost = this.transactionDepth === 0;
    if (outermost) this.db.run("BEGIN IMMEDIATE");
    this.transactionDepth++;
    try {
      const result = work();
      this.transactionDepth--;
      if (outermost) this.db.run("COMMIT");
      return result;
    } catch (error) {
      this.transactionDepth--;
      this.taskOrder = undefined;
      if (outermost) this.db.run("ROLLBACK");
      throw error;
    }
  }

  setCursor(cursor: SyncCursor): void {
    this.db.run(`INSERT INTO cursors(account_key,bgsp,gsp,remote_version,snapshot_complete)
      VALUES($accountKey,$bgsp,$gsp,$version,$complete)
      ON CONFLICT(account_key) DO UPDATE SET bgsp=excluded.bgsp,gsp=excluded.gsp,
      remote_version=excluded.remote_version,snapshot_complete=excluded.snapshot_complete`, {
      $accountKey: cursor.accountKey, $bgsp: cursor.bgsp ?? null, $gsp: cursor.gsp ?? null,
      $version: cursor.remoteVersion, $complete: cursor.snapshotComplete ? 1 : 0,
    });
  }

  getCursor(accountKey: string): SyncCursor | undefined {
    const row = rowObject<Record<string, unknown>>(this.db, "SELECT * FROM cursors WHERE account_key=$key", { $key: accountKey });
    if (!row) return undefined;
    return { accountKey: String(row.account_key), bgsp: row.bgsp == null ? undefined : String(row.bgsp),
      gsp: row.gsp == null ? undefined : String(row.gsp), remoteVersion: Number(row.remote_version),
      snapshotComplete: Number(row.snapshot_complete) === 1 };
  }

  clearRemoteIndex(accountKey: string): void {
    this.transaction(() => {
      this.db.run("DELETE FROM remote_nodes");
      this.db.run("DELETE FROM cursors WHERE account_key=$key", { $key: accountKey });
    });
  }

  resetSyncState(): void {
    this.taskOrder = undefined;
    this.transaction(() => {
      this.clearReconciliation();
      for (const table of ["confirmed_bindings", "cursors", "remote_nodes", "sync_base", "sync_base_content", "tasks", "pending_review", "suppressions", "transfer_blocks", "transfer_state", "download_blocks", "download_state"]) {
        this.db.run(`DELETE FROM ${table}`);
      }
    });
  }

  pendingReview(): string[] {
    return (this.db.exec("SELECT path FROM pending_review")[0]?.values ?? []).map(row => String(row[0]));
  }

  setReviewRequired(path: string, required: boolean): void {
    const key = normalizeVaultPath(path).toLocaleLowerCase("en-US");
    this.db.run(required ? "INSERT OR IGNORE INTO pending_review(path) VALUES(?)" : "DELETE FROM pending_review WHERE path=?", [key]);
  }

  downloadStates(): DownloadState[] {
    const result = this.db.exec("SELECT task_id,binding,identity FROM download_state")[0];
    return result?.values.map(row => ({ taskId: String(row[0]), binding: String(row[1]), identity: String(row[2]) })) ?? [];
  }

  downloadState(taskId: string): DownloadState | undefined {
    return rowObject(this.db, "SELECT task_id AS taskId,binding,identity FROM download_state WHERE task_id=?", [taskId]);
  }

  setDownloadState(state: DownloadState): void {
    this.db.run("INSERT OR REPLACE INTO download_state VALUES($id,$binding,$identity)",
      { $id: state.taskId, $binding: state.binding, $identity: state.identity });
  }

  downloadBlock(taskId: string, index: number): { hash: string; size: number } | undefined {
    return rowObject(this.db, "SELECT hash,size FROM download_blocks WHERE task_id=$id AND block_index=$index", { $id: taskId, $index: index });
  }

  saveDownloadBlock(taskId: string, index: number, hash: string, size: number): void {
    this.db.run("INSERT OR REPLACE INTO download_blocks VALUES($id,$index,$hash,$size)",
      { $id: taskId, $index: index, $hash: hash, $size: size });
    if (!this.transactionDepth && this.blocks.length < BLOCK_BATCH_SIZE) this.blocks.push({ kind: "download", taskId, index, hash, size });
  }

  clearDownload(taskId: string): void {
    this.db.run("DELETE FROM download_blocks WHERE task_id=$id", { $id: taskId });
    this.db.run("DELETE FROM download_state WHERE task_id=$id", { $id: taskId });
  }

  removeDownloadBlock(taskId: string, index: number): void {
    this.db.run("DELETE FROM download_blocks WHERE task_id=$id AND block_index=$index", { $id: taskId, $index: index });
  }

  isBindingConfirmed(accountKey: string): boolean {
    return Boolean(rowObject(this.db, "SELECT account_key FROM confirmed_bindings WHERE account_key=$key", { $key: accountKey }));
  }

  confirmBinding(accountKey: string): void {
    this.db.run(`INSERT INTO confirmed_bindings(account_key,confirmed_at) VALUES($key,$at)
      ON CONFLICT(account_key) DO UPDATE SET confirmed_at=excluded.confirmed_at`, { $key: accountKey, $at: Date.now() });
  }

  unconfirmBinding(accountKey: string): void {
    this.db.run("DELETE FROM confirmed_bindings WHERE account_key=$key", { $key: accountKey });
  }

  replaceRemoteSnapshot(nodes: RemoteNode[]): void {
    this.transaction(() => {
      this.db.run("DELETE FROM remote_nodes");
      for (const node of nodes) this.upsertRemoteNode(node);
    });
  }

  beginRemoteSnapshot(): void {
    this.db.run("DROP TABLE IF EXISTS remote_nodes_staging");
    this.db.run(`CREATE TABLE remote_nodes_staging (
      nid TEXT PRIMARY KEY,pid TEXT NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL,
      is_dir INTEGER NOT NULL,version INTEGER NOT NULL,hash TEXT,size INTEGER NOT NULL,mtime INTEGER NOT NULL,status INTEGER)`);
  }

  stageRemoteNodes(nodes: readonly RemoteNode[]): void {
    this.transaction(() => {
      const insert = this.db.prepare("INSERT INTO remote_nodes_staging VALUES(?,?,?,?,?,?,?,?,?,?)");
      try {
        for (const node of nodes) insert.run([node.nid,node.pid,node.path,node.name,node.isDir ? 1 : 0,
          node.version,node.hash ?? null,node.size,node.mtime,node.status ?? null]);
      } finally { insert.free(); }
    });
  }

  publishRemoteSnapshot(cursor: SyncCursor): void {
    this.transaction(() => {
      this.db.run("DROP TABLE remote_nodes");
      this.db.run("ALTER TABLE remote_nodes_staging RENAME TO remote_nodes");
      this.db.run("CREATE INDEX remote_nodes_path ON remote_nodes(path)");
      this.db.run("CREATE INDEX remote_nodes_path_nocase ON remote_nodes(path COLLATE NOCASE)");
      this.setCursor(cursor);
    });
  }

  discardRemoteSnapshot(): void { this.db.run("DROP TABLE IF EXISTS remote_nodes_staging"); }

  saveDiagnostics(value: unknown): void {
    this.db.run("INSERT OR REPLACE INTO sync_diagnostics VALUES(1,$data)", { $data: JSON.stringify(value) });
  }

  getDiagnostics(): unknown {
    const row = rowObject<Record<string, unknown>>(this.db, "SELECT data FROM sync_diagnostics WHERE id=1", {});
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  upsertRemoteNode(node: RemoteNode): void {
    this.db.run(`INSERT INTO remote_nodes(nid,pid,path,name,is_dir,version,hash,size,mtime,status)
      VALUES($nid,$pid,$path,$name,$dir,$version,$hash,$size,$mtime,$status)
      ON CONFLICT(nid) DO UPDATE SET pid=excluded.pid,path=excluded.path,name=excluded.name,
      is_dir=excluded.is_dir,version=excluded.version,hash=excluded.hash,size=excluded.size,
      mtime=excluded.mtime,status=excluded.status`, {
      $nid: node.nid, $pid: node.pid, $path: node.path, $name: node.name, $dir: node.isDir ? 1 : 0,
      $version: node.version, $hash: node.hash ?? null, $size: node.size, $mtime: node.mtime,
      $status: node.status ?? null,
    });
  }

  getRemoteNodes(nid?: string): RemoteNode[] {
    const result = nid === undefined ? this.db.exec("SELECT * FROM remote_nodes ORDER BY path")
      : this.db.exec("SELECT * FROM remote_nodes WHERE nid=$nid", { $nid: nid });
    if (!result[0]) return [];
    const { columns, values } = result[0];
    return values.map((valuesRow) => {
      const row = Object.fromEntries(columns.map((column, index) => [column, valuesRow[index]]));
      return { nid: String(row.nid), pid: String(row.pid), path: String(row.path), name: String(row.name),
        isDir: Number(row.is_dir) === 1, version: Number(row.version), hash: row.hash == null ? undefined : String(row.hash),
        size: Number(row.size), mtime: Number(row.mtime), status: row.status == null ? undefined : Number(row.status) };
    });
  }

  getRemoteNode(nid: string): RemoteNode | undefined { return this.getRemoteNodes(nid)[0]; }

  hasRemoteDirectory(path: string): boolean {
    return Boolean(rowObject(this.db, "SELECT nid FROM remote_nodes WHERE path=$path COLLATE NOCASE AND is_dir=1 LIMIT 1",
      { $path: path.replace(/\/+$/, "") }));
  }

  async *remoteNodeBatches(root?: string): AsyncGenerator<RemoteNode[]> {
    let rowid = 0;
    const prefix = root?.replace(/[\\%_]/g, "\\$&");
    while (true) {
      const result = this.db.exec(`SELECT rowid AS _rowid,* FROM remote_nodes WHERE rowid>$rowid
        ${prefix === undefined ? "" : "AND path LIKE $prefix ESCAPE '\\'"} ORDER BY rowid LIMIT 100`,
      prefix === undefined ? { $rowid: rowid } : { $rowid: rowid, $prefix: `${prefix}%` })[0];
      if (!result?.values.length) return;
      const rows = result.values.map(values => Object.fromEntries(result.columns.map((column, i) => [column, values[i]])));
      rowid = Number(rows.at(-1)!._rowid);
      yield rows.map(row => ({ nid: String(row.nid), pid: String(row.pid), path: String(row.path), name: String(row.name),
        isDir: Number(row.is_dir) === 1, version: Number(row.version), hash: row.hash == null ? undefined : String(row.hash),
        size: Number(row.size), mtime: Number(row.mtime), status: row.status == null ? undefined : Number(row.status) }));
    }
  }

  async *baseBatches(): AsyncGenerator<Array<[string, SyncSnapshot]>> {
    let rowid = 0;
    while (true) {
      const result = this.db.exec("SELECT rowid AS _rowid,* FROM sync_base WHERE rowid>$rowid ORDER BY rowid LIMIT 100", { $rowid: rowid })[0];
      if (!result?.values.length) return;
      const rows = result.values.map(values => Object.fromEntries(result.columns.map((column, i) => [column, values[i]])));
      rowid = Number(rows.at(-1)!._rowid);
      yield rows.map(row => [String(row.path), { nid: row.nid == null ? undefined : String(row.nid),
        hash: row.hash == null ? undefined : String(row.hash), size: Number(row.size), mtime: Number(row.mtime),
        kind: row.kind as SyncSnapshot["kind"], version: row.version == null ? undefined : Number(row.version) }]);
    }
  }

  hasBases(): boolean { return Boolean(rowObject(this.db, "SELECT path FROM sync_base LIMIT 1", {})); }

  hasRemoteTombstones(): boolean {
    return Boolean(rowObject(this.db, "SELECT nid FROM remote_nodes WHERE status IS NOT NULL AND status<>0 LIMIT 1", {}));
  }

  /** Remove remote tombstones left by older indexer versions without touching local state. */
  purgeDeletedRemoteNodes(): number {
    const nodes = this.getRemoteNodes();
    const removed = new Set(nodes
      .filter((node) => node.status !== undefined && node.status !== 0)
      .map((node) => node.nid));
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of nodes) {
        if (removed.has(node.pid) && !removed.has(node.nid)) {
          removed.add(node.nid);
          changed = true;
        }
      }
    }
    if (removed.size === 0) return 0;
    this.transaction(() => {
      for (const nid of removed) this.db.run("DELETE FROM remote_nodes WHERE nid=$nid", { $nid: nid });
    });
    return removed.size;
  }

  moveRemoteNodes(source: string, destination: string): void {
    const normalize = (path: string): string => `/${path.normalize("NFC").replaceAll("\\", "/").split("/").filter(Boolean).join("/")}`;
    const normalizedSource = normalize(source);
    const normalizedDestination = normalize(destination);
    const sourceKey = normalizedSource.toLocaleLowerCase("en-US");
    const nodes = this.getRemoteNodes().filter((node) => {
      const key = normalize(node.path).toLocaleLowerCase("en-US");
      return key === sourceKey || key.startsWith(`${sourceKey}/`);
    });
    if (nodes.length === 0) return;
    const rootName = normalizedDestination.slice(normalizedDestination.lastIndexOf("/") + 1);
    const parentPath = normalizedDestination.slice(0, normalizedDestination.lastIndexOf("/")) || "/";
    const parent = this.getRemoteNodes().find((node) => node.isDir &&
      normalize(node.path).toLocaleLowerCase("en-US") === parentPath.toLocaleLowerCase("en-US"));
    this.transaction(() => {
      for (const node of nodes) {
        const nodePath = normalize(node.path);
        const suffix = nodePath.length === normalizedSource.length ? "" : nodePath.slice(normalizedSource.length);
        this.db.run("UPDATE remote_nodes SET path=$path,name=$name,pid=$pid WHERE nid=$nid", {
          $path: `${normalizedDestination}${suffix}`,
          $name: suffix ? node.name : rootName,
          $pid: suffix ? node.pid : (parent?.nid ?? "0"),
          $nid: node.nid,
        });
      }
    });
  }

  putBase(path: string, snapshot: SyncSnapshot): void {
    const normalizedPath = normalizeVaultPath(path);
    this.db.run(`INSERT INTO sync_base(path,nid,hash,size,mtime,kind,version)
      VALUES($path,$nid,$hash,$size,$mtime,$kind,$version)
      ON CONFLICT(path) DO UPDATE SET nid=excluded.nid,hash=excluded.hash,size=excluded.size,
      mtime=excluded.mtime,kind=excluded.kind,version=excluded.version`, {
      $path: normalizedPath, $nid: snapshot.nid ?? null, $hash: snapshot.hash ?? null, $size: snapshot.size,
      $mtime: snapshot.mtime, $kind: snapshot.kind, $version: snapshot.version ?? null,
    });
    this.db.run("DELETE FROM sync_base_content WHERE path=? COLLATE NOCASE AND hash IS NOT ? COLLATE NOCASE",
      [normalizedPath, snapshot.kind === "file" ? snapshot.hash ?? null : null]);
  }

  getBase(path: string): SyncSnapshot | undefined {
    const normalizedPath = normalizeVaultPath(path);
    const row = rowObject<Record<string, unknown>>(this.db,
      "SELECT * FROM sync_base WHERE lower(path)=lower($path) LIMIT 1", { $path: normalizedPath });
    if (!row) return undefined;
    return { nid: row.nid == null ? undefined : String(row.nid), hash: row.hash == null ? undefined : String(row.hash),
      size: Number(row.size), mtime: Number(row.mtime), kind: row.kind as "file" | "directory",
      version: row.version == null ? undefined : Number(row.version) };
  }

  getBases(): Map<string, SyncSnapshot> {
    const result = new Map<string, SyncSnapshot>();
    const query = this.db.exec("SELECT * FROM sync_base ORDER BY path")[0];
    if (!query) return result;
    for (const values of query.values) {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      result.set(normalizeVaultPath(String(row.path)), {
        nid: row.nid == null ? undefined : String(row.nid), hash: row.hash == null ? undefined : String(row.hash),
        size: Number(row.size), mtime: Number(row.mtime), kind: row.kind as "file" | "directory",
        version: row.version == null ? undefined : Number(row.version),
      });
    }
    return result;
  }

  deleteBase(path: string): void {
    const normalizedPath = normalizeVaultPath(path);
    this.transaction(() => {
      this.db.run("DELETE FROM sync_base WHERE lower(path)=lower($path)", { $path: normalizedPath });
      this.db.run("DELETE FROM sync_base_content WHERE lower(path)=lower($path)", { $path: normalizedPath });
    });
  }

  putBaseContent(path: string, hash: string, content: Uint8Array): void {
    const normalizedPath = normalizeVaultPath(path);
    if (!isMergeBase(normalizedPath, content)) return;
    this.db.run(`INSERT INTO sync_base_content(path,hash,content) VALUES($path,$hash,$content)
      ON CONFLICT(path) DO UPDATE SET hash=excluded.hash,content=excluded.content`, {
      $path: normalizedPath, $hash: hash, $content: content,
    });
  }

  hasBaseContent(path: string, hash: string): boolean {
    return this.db.exec("SELECT 1 FROM sync_base_content WHERE path=? COLLATE NOCASE AND hash=? COLLATE NOCASE LIMIT 1",
      [normalizeVaultPath(path), hash]).length > 0;
  }

  getBaseContent(path: string, hash?: string): Uint8Array | undefined {
    const normalizedPath = normalizeVaultPath(path);
    const row = rowObject<{ hash: unknown; content: unknown }>(this.db,
      "SELECT hash,content FROM sync_base_content WHERE path=$path COLLATE NOCASE LIMIT 1", { $path: normalizedPath });
    if (!row || (hash && String(row.hash).toLowerCase() !== hash.toLowerCase())) return undefined;
    return row.content instanceof Uint8Array ? new Uint8Array(row.content) : undefined;
  }


  deleteBaseTree(path: string): void {
    const normalizedPath = normalizeVaultPath(path);
    const key = normalizedPath.toLocaleLowerCase("en-US");
    const paths = [...this.getBases().keys()].filter((candidate) => {
      const candidateKey = candidate.toLocaleLowerCase("en-US");
      return candidateKey === key || candidateKey.startsWith(`${key}/`);
    });
    this.transaction(() => {
      for (const candidate of paths) {
        this.db.run("DELETE FROM sync_base WHERE lower(path)=lower($path)", { $path: candidate });
        this.db.run("DELETE FROM sync_base_content WHERE lower(path)=lower($path)", { $path: candidate });
      }
    });
  }

  moveBase(source: string, destination: string): void {
    const normalizedSource = normalizeVaultPath(source);
    const normalizedDestination = normalizeVaultPath(destination);
    const query = this.db.exec("SELECT path FROM sync_base")[0];
    const contentQuery = this.db.exec("SELECT path FROM sync_base_content")[0];
    if (!query && !contentQuery) return;
    const sourceKey = normalizedSource.toLocaleLowerCase("en-US");
    const mappings = (query?.values ?? []).map((row) => {
      const oldPath = normalizeVaultPath(String(row[0]));
      const oldKey = oldPath.toLocaleLowerCase("en-US");
      return { oldPath, oldKey };
    }).filter(({ oldKey }) => oldKey === sourceKey || oldKey.startsWith(`${sourceKey}/`)).map(({ oldPath }) => {
      const suffix = oldPath.length === normalizedSource.length ? "" : oldPath.slice(normalizedSource.length);
      return { oldPath, newPath: `${normalizedDestination}${suffix}` };
    });
    const contentMappings = (contentQuery?.values ?? []).map((row) => normalizeVaultPath(String(row[0])))
      .filter((oldPath) => { const key = oldPath.toLocaleLowerCase("en-US"); return key === sourceKey || key.startsWith(`${sourceKey}/`); })
      .map((oldPath) => ({ oldPath, newPath: `${normalizedDestination}${oldPath.length === normalizedSource.length ? "" : oldPath.slice(normalizedSource.length)}` }));
    const token = `.__yunpan_sync_move_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    this.transaction(() => {
      mappings.forEach(({ oldPath }, index) => this.db.run(
        "UPDATE sync_base SET path=$temporary WHERE lower(path)=lower($path)",
        { $temporary: `${token}_b_${index}`, $path: oldPath },
      ));
      mappings.forEach(({ newPath }, index) => this.db.run(
        "UPDATE sync_base SET path=$destination WHERE path=$temporary",
        { $destination: newPath, $temporary: `${token}_b_${index}` },
      ));
      contentMappings.forEach(({ oldPath }, index) => this.db.run(
        "UPDATE sync_base_content SET path=$temporary WHERE lower(path)=lower($path)",
        { $temporary: `${token}_c_${index}`, $path: oldPath },
      ));
      contentMappings.forEach(({ newPath }, index) => {
        const temporary = `${token}_c_${index}`;
        if (mayStoreMergeBase(newPath, 0)) {
          this.db.run("UPDATE sync_base_content SET path=? WHERE path=?", [newPath, temporary]);
        } else this.db.run("DELETE FROM sync_base_content WHERE path=?", [temporary]);
      });
    });
  }

  relocateTasks(source: string, destination: string): void {
    this.taskOrder = undefined;
    const normalizedSource = normalizeVaultPath(source);
    const normalizedDestination = normalizeVaultPath(destination);
    const query = this.db.exec("SELECT id,kind,path,payload FROM tasks WHERE state IN ('queued','retry','failed')")[0];
    if (!query) return;
    const sourceKey = normalizedSource.toLocaleLowerCase("en-US");
    for (const values of query.values) {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      const taskPath = normalizeVaultPath(String(row.path));
      const taskKey = taskPath.toLocaleLowerCase("en-US");
      if (taskKey !== sourceKey && !taskKey.startsWith(`${sourceKey}/`)) continue;
      const suffix = taskPath.length === normalizedSource.length ? "" : taskPath.slice(normalizedSource.length);
      const nextPath = `${normalizedDestination}${suffix}`;
      if ((row.kind === "rename" || row.kind === "move") && taskPath === normalizedSource) {
        this.clearTransfer(String(row.id));
        this.db.run("DELETE FROM tasks WHERE id=$id", { $id: String(row.id) });
      } else if ((row.kind === "rename" || row.kind === "move") && taskPath !== normalizedSource) {
        let payload: Record<string, unknown> | undefined;
        try { payload = JSON.parse(String(row.payload)) as Record<string, unknown>; } catch { payload = undefined; }
        const taskDestination = typeof payload?.destination === "string" ? normalizeVaultPath(payload.destination) : undefined;
        const destinationKey = taskDestination?.toLocaleLowerCase("en-US");
        const nextDestination = destinationKey && (destinationKey === sourceKey || destinationKey.startsWith(`${sourceKey}/`))
          ? `${normalizedDestination}${taskDestination!.slice(normalizedSource.length)}` : taskDestination;
        this.db.run("UPDATE tasks SET path=$path,payload=$payload WHERE id=$id", {
          $path: nextPath, $payload: JSON.stringify(nextDestination ? { ...payload, destination: nextDestination } : payload ?? {}), $id: String(row.id),
        });
      } else {
        this.db.run("UPDATE tasks SET path=$path WHERE id=$id", { $path: nextPath, $id: String(row.id) });
      }
    }
  }

  suppress(path: string, operation: string, expectedHash: string | undefined, expiresAt: number): void {
    const normalizedPath = normalizeVaultPath(path);
    this.db.run(`INSERT INTO suppressions(path,operation,expected_hash,expires_at) VALUES($path,$operation,$hash,$expires)
      ON CONFLICT(path) DO UPDATE SET operation=excluded.operation,expected_hash=excluded.expected_hash,expires_at=excluded.expires_at`, {
      $path: normalizedPath, $operation: operation, $hash: expectedHash ?? null, $expires: expiresAt,
    });
  }

  consumeSuppression(path: string, now = Date.now()): boolean {
    const normalizedPath = normalizeVaultPath(path);
    this.db.run("DELETE FROM suppressions WHERE expires_at<$now", { $now: now });
    const row = rowObject<Record<string, unknown>>(this.db,
      "SELECT path FROM suppressions WHERE lower(path)=lower($path)", { $path: normalizedPath });
    if (!row) return false;
    this.db.run("DELETE FROM suppressions WHERE path=$path", { $path: String(row.path) });
    return true;
  }

  taskCounts(): { queued: number; failed: number } {
    const queued = rowObject<Record<string, unknown>>(this.db,
      "SELECT COUNT(*) AS count FROM tasks WHERE state IN ('queued','running','retry')", {})?.count ?? 0;
    const failed = rowObject<Record<string, unknown>>(this.db,
      "SELECT COUNT(*) AS count FROM tasks WHERE state='failed'", {})?.count ?? 0;
    return { queued: Number(queued), failed: Number(failed) };
  }

  retryFailedTasks(): number {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state='retry',next_run_at=0 WHERE state IN ('retry','failed')");
    return this.db.getRowsModified();
  }

  makeRetryTasksRunnable(): number {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET next_run_at=0 WHERE state='retry'");
    return this.db.getRowsModified();
  }

  retryTask(id: string): boolean {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state='retry',next_run_at=0 WHERE id=$id AND state IN ('retry','failed')", { $id: id });
    return this.db.getRowsModified() === 1;
  }

  removeFailedTask(id: string): boolean {
    this.taskOrder = undefined;
    return this.transaction(() => {
      this.db.run("DELETE FROM tasks WHERE id=$id AND state IN ('retry','failed')", { $id: id });
      if (this.db.getRowsModified() !== 1) return false;
      this.clearTransfer(id);
      return true;
    });
  }

  replacePendingTask(id: string, replacement: NewSyncTask): boolean {
    this.taskOrder = undefined;
    return this.transaction(() => {
      this.db.run("DELETE FROM tasks WHERE id=$id AND state IN ('queued','retry','failed')", { $id: id });
      if (this.db.getRowsModified() !== 1) return false;
      this.clearTransfer(id);
      this.enqueue(replacement);
      return true;
    });
  }

  updateTaskPayload(id: string, payload: unknown): void {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET payload=$payload WHERE id=$id", { $id: id, $payload: JSON.stringify(payload) });
  }

  updateTaskPlan(id: string, nid: string | undefined, payload: unknown, path?: string): void {
    this.taskOrder = undefined;
    this.db.run(`UPDATE tasks SET nid=$nid,payload=$payload${path === undefined ? "" : ",path=$path"} WHERE id=$id`, {
      $id: id, $nid: nid ?? null, $payload: JSON.stringify(payload), ...(path === undefined ? {} : { $path: normalizeVaultPath(path) }),
    });
  }

  getTransferSession(taskId: string): { tid: string; endpoint: string; ticket: string; fileHash: string; finalTicket?: string } | undefined {
    const row = rowObject<Record<string, unknown>>(this.db, "SELECT * FROM transfer_state WHERE task_id=$id", { $id: taskId });
    if (!row) return undefined;
    return { tid: String(row.tid), endpoint: String(row.endpoint), ticket: String(row.ticket), fileHash: String(row.file_hash),
      finalTicket: row.final_ticket == null ? undefined : String(row.final_ticket) };
  }

  saveTransferSession(taskId: string, session: { tid: string; endpoint: string; ticket: string; fileHash: string; finalTicket?: string }): void {
    this.db.run(`INSERT INTO transfer_state(task_id,tid,endpoint,ticket,file_hash,final_ticket,updated_at)
      VALUES($id,$tid,$endpoint,$ticket,$hash,$final,$at)
      ON CONFLICT(task_id) DO UPDATE SET tid=excluded.tid,endpoint=excluded.endpoint,ticket=excluded.ticket,
      file_hash=excluded.file_hash,final_ticket=excluded.final_ticket,updated_at=excluded.updated_at`, {
      $id: taskId, $tid: session.tid, $endpoint: session.endpoint, $ticket: session.ticket,
      $hash: session.fileHash, $final: session.finalTicket ?? null, $at: Date.now(),
    });
  }

  completedTransferBlocks(taskId: string): Set<number> {
    const query = this.db.exec("SELECT block_index FROM transfer_blocks WHERE task_id=$id AND completed=1", { $id: taskId })[0];
    return new Set(query?.values.map((row) => Number(row[0])) ?? []);
  }

  completeTransferBlock(taskId: string, blockIndex: number): void {
    this.db.run(`INSERT INTO transfer_blocks(task_id,block_index,completed) VALUES($id,$index,1)
      ON CONFLICT(task_id,block_index) DO UPDATE SET completed=1`, { $id: taskId, $index: blockIndex });
    if (!this.transactionDepth && this.blocks.length < BLOCK_BATCH_SIZE) this.blocks.push({ kind: "upload", taskId, index: blockIndex });
  }

  clearTransfer(taskId: string): void {
    this.transaction(() => {
      this.db.run("DELETE FROM transfer_blocks WHERE task_id=$id", { $id: taskId });
      this.db.run("DELETE FROM transfer_state WHERE task_id=$id", { $id: taskId });
    });
  }

  recordConflict(originalPath: string, conflictPath: string, metadata: ConflictMetadata = {}): void {
    this.db.run(`INSERT INTO conflicts(original_path,conflict_path,created_at,resolved,metadata)
      SELECT $original,$conflict,$at,0,$metadata WHERE NOT EXISTS (SELECT 1 FROM conflicts WHERE conflict_path=$conflict)`, {
      $original: originalPath, $conflict: conflictPath, $at: Date.now(), $metadata: JSON.stringify(metadata),
    });
  }

  listUnresolvedConflicts(): SyncConflict[] {
    const query = this.db.exec("SELECT id,original_path,conflict_path,created_at,metadata FROM conflicts WHERE resolved=0 ORDER BY created_at DESC,id DESC")[0];
    if (!query) return [];
    return query.values.map((values) => {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      const metadata = JSON.parse(String(row.metadata)) as ConflictMetadata;
      return { ...metadata, id: Number(row.id), originalPath: String(row.original_path),
        conflictPath: String(row.conflict_path), createdAt: Number(row.created_at) };
    });
  }

  unresolvedConflictCount(): number {
    return Number(rowObject<Record<string, unknown>>(this.db,
      "SELECT COUNT(*) AS count FROM conflicts WHERE resolved=0", {})?.count ?? 0);
  }

  resolveConflict(id: number): boolean {
    this.db.run("UPDATE conflicts SET resolved=1 WHERE id=$id AND resolved=0", { $id: id });
    return this.db.getRowsModified() === 1;
  }

  enqueue(task: NewSyncTask): void {
    this.taskOrder = undefined;
    const normalizedPath = normalizeVaultPath(task.path);
    let existing: unknown;
    if (this.enqueueLookup) {
      this.enqueueLookup.bind({ $kind: task.kind, $path: normalizedPath });
      existing = this.enqueueLookup.step();
      this.enqueueLookup.reset();
    } else existing = rowObject<Record<string, unknown>>(this.db,
      "SELECT id FROM tasks WHERE kind=$kind AND path=$path AND state IN ('queued','running','retry','failed') LIMIT 1",
      { $kind: task.kind, $path: normalizedPath });
    if (existing) return;
    const sql = `INSERT INTO tasks(id,kind,path,nid,state,expected_local_hash,expected_remote_version,attempt,next_run_at,payload)
      VALUES($id,$kind,$path,$nid,'queued',$hash,$version,0,$next,$payload)
      ON CONFLICT(id) DO NOTHING`;
    const params = {
      $id: task.id, $kind: task.kind, $path: normalizedPath, $nid: task.nid ?? null,
      $hash: task.expectedLocalHash ?? null, $version: task.expectedRemoteVersion ?? null,
      $next: task.nextRunAt ?? Date.now(), $payload: JSON.stringify(task.payload ?? {}),
    };
    if (this.enqueueInsert) this.enqueueInsert.run(params);
    else this.db.run(sql, params);
  }

  taskBatch(work: () => void): void {
    this.transaction(() => {
      this.enqueueLookup = this.db.prepare("SELECT id FROM tasks WHERE kind=$kind AND path=$path AND state IN ('queued','running','retry','failed') LIMIT 1");
      this.enqueueInsert = this.db.prepare(`INSERT INTO tasks(id,kind,path,nid,state,expected_local_hash,expected_remote_version,attempt,next_run_at,payload)
        VALUES($id,$kind,$path,$nid,'queued',$hash,$version,0,$next,$payload) ON CONFLICT(id) DO NOTHING`);
      try { work(); } finally {
        this.enqueueLookup.free(); this.enqueueInsert.free();
        this.enqueueLookup = undefined; this.enqueueInsert = undefined;
      }
    });
  }

  markTaskRunning(id: string): void {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state='running' WHERE id=$id AND state IN ('queued','retry')", { $id: id });
  }

  private order(kinds?: TaskKind[], dependencies = false, ids?: readonly string[]): TaskOrder {
    if (!this.taskOrder?.matches(kinds, dependencies, ids)) {
      this.taskOrder = new TaskOrder(this.listPendingTasks(), kinds, dependencies, ids);
    }
    return this.taskOrder;
  }

  claimNextRunnableTask(now = Date.now(), kinds?: TaskKind[], dependencies = false, ids?: readonly string[]): SyncTask | undefined {
    if (ids?.length === 0) return undefined;
    return this.transaction(() => {
      for (;;) {
        const id = this.order(kinds, dependencies, ids).take(now);
        if (!id) return undefined;
        this.db.run("UPDATE tasks SET state='running' WHERE id=$id AND state IN ('queued','retry') AND next_run_at<=$now",
          { $id: id, $now: now });
        if (this.db.getRowsModified() !== 1) {
          this.taskOrder = undefined;
          continue;
        }
        const row = rowObject<Record<string, unknown>>(this.db, "SELECT * FROM tasks WHERE id=$id", { $id: id });
        return row ? this.taskFromRow(row) : undefined;
      }
    });
  }

  nextTaskTime(kinds?: TaskKind[], dependencies = false, ids?: readonly string[]): number | undefined {
    if (ids?.length === 0) return undefined;
    return this.order(kinds, dependencies, ids).nextTime();
  }

  failBlockedTasks(ids?: readonly string[]): void {
    const blocked = this.order(undefined, true, ids).blockedIds();
    if (!blocked.length) return;
    this.taskOrder = undefined;
    this.transaction(() => {
      for (const id of blocked) {
        this.db.run(`UPDATE tasks SET state='failed',last_error='父目录或前置任务同步失败，请先重试前置任务'
          WHERE id=? AND state IN ('queued','retry')`, [id]);
      }
    });
  }

  private trimOrdinaryHistory(): number {
    // Completed recycles are receipts used to reconcile stale cloud listings.
    // Other completions carry no retry state. Keep the newest 256 in batches.
    this.db.run(`DELETE FROM tasks WHERE kind<>'recycle' AND state='done' AND rowid < (
      SELECT rowid FROM tasks WHERE kind<>'recycle' AND state='done' ORDER BY rowid DESC LIMIT 1 OFFSET 255
    )`);
    return this.db.getRowsModified();
  }

  completeTask(id: string): void {
    this.db.run("UPDATE tasks SET state='done',last_error=NULL WHERE id=$id", { $id: id });
    if (!this.db.getRowsModified()) return;
    this.taskOrder?.complete(id);
    if (++this.completedSinceTrim >= 256) {
      this.trimOrdinaryHistory();
      this.completedSinceTrim = 0;
    }
  }

  deferTask(id: string, message?: string): void {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state='queued',next_run_at=0,last_error=$error WHERE id=$id AND state='running'",
      { $id: id, $error: message ?? null });
  }

  removeCompletedRecycleTask(id: string): boolean {
    return this.transaction(() => {
      this.db.run("DELETE FROM tasks WHERE id=$id AND kind='recycle' AND state='done'", { $id: id });
      if (this.db.getRowsModified() !== 1) return false;
      this.clearTransfer(id);
      return true;
    });
  }

  requeueStaleCompletedRecycleTasks(
    remoteByPath: ReadonlyMap<string, { nid: string; version?: number }>,
    localPaths: ReadonlySet<string>,
    currentRemoteVersion?: number,
    restoreBase: (path: string, snapshot: SyncSnapshot) => void = (path, snapshot) => this.putBase(path, snapshot),
  ): number {
    const remote = new Map([...remoteByPath].map(([path, node]) => [
      normalizeVaultPath(path).toLocaleLowerCase("en-US"), node,
    ]));
    const local = new Set([...localPaths].map((path) => normalizeVaultPath(path).toLocaleLowerCase("en-US")));
    const query = this.db.exec("SELECT * FROM tasks WHERE kind='recycle' AND state='done' ORDER BY rowid")[0];
    if (!query) return 0;
    const tasks = query.values.map((values) => {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      return this.taskFromRow(row);
    });
    this.taskOrder = undefined;
    let requeued = 0;
    this.transaction(() => {
      for (const task of tasks) {
        let key: string;
        try { key = normalizeVaultPath(task.path).toLocaleLowerCase("en-US"); }
        catch { this.removeCompletedRecycleTask(task.id); continue; }
        const current = remote.get(key);
        const payload = task.payload as {
          remote?: SyncSnapshot; base?: SyncSnapshot;
          recycledAtRemoteVersion?: number; recycledAtNodeVersion?: number;
        };
        const recordedRemoteVersion = payload.recycledAtRemoteVersion;
        const recordedNodeVersion = payload.recycledAtNodeVersion;
        const hasRecordedVersion = Number.isFinite(recordedRemoteVersion) ||
          (Number.isFinite(recordedNodeVersion) && recordedNodeVersion! > 0);

        // A completed task from before this fix cannot distinguish a delayed index
        // from a later recycle-bin restore. Retire it once so it cannot delete a
        // restored object forever.
        if (!hasRecordedVersion) { this.removeCompletedRecycleTask(task.id); continue; }
        if (!task.nid || !current || current.nid !== task.nid || local.has(key)) {
          this.removeCompletedRecycleTask(task.id);
          continue;
        }

        const currentNodeVersion = current.version;
        // Missing/invalid node versions are normalized to zero by the indexer.
        const hasNodeVersions = Number.isFinite(recordedNodeVersion) && recordedNodeVersion! > 0 &&
          Number.isFinite(currentNodeVersion) && currentNodeVersion! > 0;
        const nodeChanged = hasNodeVersions && currentNodeVersion! > recordedNodeVersion!;
        const remoteChanged = Number.isFinite(recordedRemoteVersion) && Number.isFinite(currentRemoteVersion) &&
          (currentRemoteVersion as number) > (recordedRemoteVersion as number);
        // Prefer the node version: account-level changes elsewhere must not make a
        // stale delete look like a restore. Fall back to the account version only
        // when either side lacks a usable node version.
        const wasRestored = hasNodeVersions
          ? nodeChanged
          : remoteChanged;
        if (wasRestored) {
          this.removeCompletedRecycleTask(task.id);
          continue;
        }

        const snapshot = payload.remote ?? payload.base;
        if (snapshot?.kind !== "file" && snapshot?.kind !== "directory") {
          this.removeCompletedRecycleTask(task.id);
          continue;
        }
        restoreBase(task.path, snapshot);
        this.db.run("UPDATE tasks SET state='queued',next_run_at=0,last_error=NULL WHERE id=$id", { $id: task.id });
        requeued++;
      }
    });
    return requeued;
  }

  failTask(id: string, error: string, retryAt?: number): void {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state=$state,attempt=attempt+1,next_run_at=$next,last_error=$error WHERE id=$id", {
      $state: retryAt === undefined ? "failed" : "retry", $next: retryAt ?? Date.now(), $error: error.slice(0, 1000), $id: id,
    });
  }

  recoverInterruptedTasks(forceReconciliation = false): number {
    this.taskOrder = undefined;
    this.db.run("UPDATE tasks SET state='queued',next_run_at=0,last_error=NULL WHERE state='running' OR (state='retry' AND last_error IN ('Interrupted by shutdown','同步已停止'))");
    const count = this.db.getRowsModified();
    if (count || forceReconciliation) this.requireReconciliation();
    return count;
  }

  // Keep the recovery intent until the remote and local scans have succeeded,
  // even if the plugin reloads before login or an interrupted run is resumed.
  requireReconciliation(): void {
    this.db.run("INSERT OR REPLACE INTO sync_state(key,value) VALUES('needs_reconciliation',1)");
  }

  needsReconciliation(): boolean {
    return this.db.exec("SELECT 1 FROM sync_state WHERE key='needs_reconciliation'").length > 0;
  }

  clearReconciliation(): void {
    this.db.run("DELETE FROM sync_state WHERE key='needs_reconciliation'");
  }

  listTransferTasks(): SyncTask[] {
    const query = this.db.exec(`SELECT * FROM tasks
      WHERE kind IN ('upload','download') AND state IN ('queued','running','retry','failed')
      ORDER BY rowid`)[0];
    if (!query) return [];
    return query.values.map((values) => {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      return this.taskFromRow(row);
    });
  }

  listPendingTasks(): SyncTask[] {
    const query = this.db.exec(`SELECT * FROM tasks
      WHERE state IN ('queued','running','retry','failed') ORDER BY rowid`)[0];
    if (!query) return [];
    return query.values.map((values) => {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      return this.taskFromRow(row);
    });
  }

  listFailedTasks(): SyncTask[] {
    const query = this.db.exec(`SELECT * FROM tasks
      WHERE state IN ('retry','failed') ORDER BY rowid`)[0];
    if (!query) return [];
    return query.values.map((values) => {
      const row = Object.fromEntries(query.columns.map((column, index) => [column, values[index]]));
      return this.taskFromRow(row);
    });
  }

  removeObsoleteRecycleTasks(existingRemotePaths: ReadonlySet<string>): number {
    const existing = new Set([...existingRemotePaths].map((path) => normalizeVaultPath(path).toLocaleLowerCase("en-US")));
    const query = this.db.exec("SELECT id,path FROM tasks WHERE kind='recycle' AND state IN ('queued','retry','failed')")[0];
    if (!query) return 0;
    const ids = query.values.filter((row) => !existing.has(normalizeVaultPath(String(row[1])).toLocaleLowerCase("en-US")))
      .map((row) => String(row[0]));
    if (ids.length > 0) this.removeTasks(ids);
    return ids.length;
  }

  removeObsoleteLocalTasks(existingLocalPaths: ReadonlySet<string>): number {
    const existing = new Set([...existingLocalPaths].map((path) => normalizeVaultPath(path).toLocaleLowerCase("en-US")));
    const query = this.db.exec("SELECT id,path FROM tasks WHERE kind IN ('upload','mkdir') AND state IN ('queued','retry','failed')")[0];
    if (!query) return 0;
    const ids = query.values.filter((row) => !existing.has(normalizeVaultPath(String(row[1])).toLocaleLowerCase("en-US")))
      .map((row) => String(row[0]));
    this.removeTasks(ids);
    return ids.length;
  }

  removeTasks(ids: readonly string[]): void {
    this.taskOrder = undefined;
    this.transaction(() => {
      for (const id of ids) {
        this.clearTransfer(id);
        this.db.run("DELETE FROM tasks WHERE id=$id AND state IN ('queued','retry','failed')", { $id: id });
      }
    });
  }

  skipRunningTask(id: string): void {
    this.taskOrder = undefined;
    this.transaction(() => {
      const children = new Map<string, string[]>();
      for (const task of this.listPendingTasks()) {
        const parent = (task.payload as { derivedFrom?: string }).derivedFrom;
        if (parent) { const group = children.get(parent) ?? []; group.push(task.id); children.set(parent, group); }
      }
      const ids = new Set([id]);
      for (const current of ids) for (const child of children.get(current) ?? []) ids.add(child);
      for (const current of ids) {
        this.clearTransfer(current);
        this.db.run("DELETE FROM tasks WHERE id=$id AND state IN ('running','queued','retry','failed')", { $id: current });
      }
    });
  }

  nextRunnableTask(now = Date.now(), kinds?: TaskKind[]): SyncTask | undefined {
    const kindClause = kinds?.length ? ` AND kind IN (${kinds.map((_, index) => `$kind${index}`).join(",")})` : "";
    const params: Record<string, string | number> = { $now: now };
    kinds?.forEach((kind, index) => { params[`$kind${index}`] = kind; });
    const row = rowObject<Record<string, unknown>>(this.db,
      `SELECT * FROM tasks WHERE state IN ('queued','retry') AND next_run_at<=$now${kindClause} ORDER BY next_run_at,rowid LIMIT 1`, params);
    if (!row) return undefined;
    return this.taskFromRow(row);
  }

  private taskFromRow(row: Record<string, unknown>): SyncTask {
    // Historical invalid names must remain readable for identity-based replanning.
    // Execution validates paths separately; never silently sanitize them here.
    return { id: String(row.id), kind: row.kind as TaskKind, path: String(row.path),
      nid: row.nid == null ? undefined : String(row.nid), state: row.state as TaskState,
      expectedLocalHash: row.expected_local_hash == null ? undefined : String(row.expected_local_hash),
      expectedRemoteVersion: row.expected_remote_version == null ? undefined : Number(row.expected_remote_version),
      attempt: Number(row.attempt), nextRunAt: Number(row.next_run_at), payload: JSON.parse(String(row.payload)),
      lastError: row.last_error == null ? undefined : String(row.last_error) };
  }

  

  

  

  getLastSuccessfulSync(): number | undefined {
    const row = rowObject<Record<string, unknown>>(this.db, "SELECT value FROM sync_state WHERE key='last_success'", {});
    return row ? Number(row.value) : undefined;
  }

  setLastSuccessfulSync(at: number | undefined): void {
    if (at === undefined) {
      this.db.run("DELETE FROM sync_state WHERE key='last_success'");
      return;
    }
    if (!Number.isFinite(at) || at < 0) throw new Error("Invalid synchronization timestamp");
    this.db.run("INSERT INTO sync_state(key,value) VALUES('last_success',$at) ON CONFLICT(key) DO UPDATE SET value=excluded.value", { $at: at });
  }

  clearProductionBinding(): void {
    this.transaction(() => {
      this.resetSyncState();
      this.db.run("DELETE FROM sync_state");
    });
  }

  export(): Uint8Array {
    // sql.js closes and reopens the connection, resetting total_changes().
    this.exports++;
    this.scanChanges = 0;
    this.blocks = [];
    return this.db.export();
  }
  close(): void { this.db.close(); }
}
