import type { DataAdapter } from "obsidian";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import sqlWasmBinary from "sql.js/dist/sql-wasm.wasm";
import { BLOCK_BATCH_SIZE, DATABASE_VERSION, SyncDatabase, type DatabaseRevision } from "./database.js";
import { BlockJournal } from "./block-journal.js";
import { saveFailure, StorageError, storageFailure } from "./errors.js";
import { snapshotFiles, type SnapshotFiles } from "./snapshot-files.js";

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function loadSnapshot(SQL: SqlJsStatic, bytes: Uint8Array): SyncDatabase {
  // sql.js treats empty input as a new, valid database.
  if (!bytes.length) throw new StorageError("corrupt", "Empty database snapshot");
  const raw = new SQL.Database(bytes);
  try {
    // Validate before migration can create missing tables or alter the schema.
    if (Number(raw.exec("PRAGMA user_version")[0]?.values[0]?.[0]) > DATABASE_VERSION) {
      throw new StorageError("version", "Database schema is newer than this plugin");
    }
    if (raw.exec("PRAGMA quick_check(1)")[0]?.values[0]?.[0] !== "ok") {
      throw new StorageError("corrupt", "Invalid database snapshot");
    }
    // A partial SQLite dump can pass quick_check even with whole tables missing.
    // Check the original task and baseline schema before migration can recreate it.
    raw.exec(`
      SELECT id,kind,path,state,attempt,next_run_at,payload FROM tasks LIMIT 0;
      SELECT path,nid,hash,size,mtime,kind FROM sync_base LIMIT 0;
    `);
    return new SyncDatabase(raw);
  } catch (error) {
    raw.close();
    if (error instanceof Error && /no such (table|column):/i.test(error.message)) {
      throw new StorageError("corrupt", error);
    }
    throw error;
  }
}

export class DatabasePersistence {
  private saving?: Promise<void>;
  private requested = 0;
  private persisted = 0;
  private snapshot?: DatabaseRevision;
  private urgent = false;
  private journaledChanges = 0;

  private constructor(
    readonly database: SyncDatabase,
    private readonly files: SnapshotFiles,
    private readonly journal: BlockJournal,
    readonly recovered = false,
  ) {}

  static async open(adapter: DataAdapter, pluginDir: string): Promise<DatabasePersistence> {
    const SQL = await initSqlJs({ wasmBinary: arrayBuffer(sqlWasmBinary) });
    try {
      const files = await snapshotFiles(adapter, pluginDir + "/sync.sqlite");
      const journal = new BlockJournal(await snapshotFiles(adapter, pluginDir + "/sync.sqlite", ".progress"));
      const main = files.path;
      let damagedMain = false;
      let invalid: StorageError | undefined;
      // A backup was committed before the interrupted write. Prefer it to
      // an uncommitted temp file, even if both pass integrity checks.
      for (const path of [main, main + ".backup", main + ".tmp"]) {
        const bytes = await files.read(path);
        if (!bytes) continue;
        let database: SyncDatabase;
        try {
          database = loadSnapshot(SQL, bytes);
        } catch (error) {
          const failure = storageFailure(error);
          if (failure?.kind !== "corrupt") throw error;
          invalid = failure;
          if (path === main) damagedMain = true;
          continue;
        }
        if (path !== main) {
          try {
            database.requireReconciliation();
            if (damagedMain) await files.rename(main, main + ".corrupt-" + crypto.randomUUID());
            await files.rename(path, main);
          } catch (error) {
            database.close();
            throw error;
          }
        }
        const persistence = new DatabasePersistence(database, files, journal, path !== main);
        if (!persistence.recovered) persistence.snapshot = database.initialRevision;
        try {
          await journal.restore(database);
          return persistence;
        } catch (error) {
          database.close();
          throw error;
        }
      }
      if (invalid) throw invalid;
      await journal.restore();
      return new DatabasePersistence(new SyncDatabase(new SQL.Database()), files, journal);
    } catch (error) {
      throw storageFailure(error) ?? new StorageError("open", error);
    }
  }

  private async flush(allowBlocks: boolean): Promise<void> {
    const current = this.database.revision();
    if (this.snapshot?.epoch === current.epoch) {
      const changes = current.changes - this.snapshot.changes;
      if (changes === 0) {
        await Promise.all([this.files.check(), this.journal.check()]);
        // A valid replay always changes SQLite. Anything still present here
        // is stale, e.g. a crash between snapshot replacement and cleanup.
        await this.journal.compact();
        return;
      }
      const summary = this.database.pendingScanSummary(changes);
      if (summary) {
        if (this.journaledChanges === changes) {
          await Promise.all([this.files.check(), this.journal.check()]);
          return;
        }
        const key = this.database.progressKey();
        if (key && await this.journal.writeSummary(key, summary, this.files)) {
          this.journaledChanges = changes;
          return;
        }
      }
      if (allowBlocks && changes > 0 && changes < BLOCK_BATCH_SIZE) {
        const blocks = this.database.pendingBlocks();
        const key = this.database.progressKey();
        // Any other SQL write (including a task state change) forces a full
        // snapshot. Never let a block acknowledgment cover unrelated work.
        if (key && changes === blocks.length && blocks.every(block => this.database.hasBlockSession(block))) {
          if (this.journaledChanges === changes) return this.journal.check();
          if (await this.journal.write(key, blocks, this.files)) {
            this.journaledChanges = changes;
            return;
          }
        }
      }
    }
    this.database.rotateProgressKey();
    const bytes = this.database.export();
    if (!bytes.length) throw new Error("Empty database export");
    // Take the revision before yielding, publish it only after replacement.
    const captured = this.database.revision();
    await this.files.replace(bytes, () => this.journal.check());
    this.snapshot = captured;
    this.journaledChanges = 0;
    await this.journal.compact();
  }

  async save(mode?: "block"): Promise<void> {
    const version = ++this.requested;
    if (mode !== "block") this.urgent = true;
    while (this.persisted < version) {
      if (!this.saving) {
        this.saving = Promise.resolve().then(async () => {
          try {
            // Collect concurrent block completions during the file check.
            // A critical request in the batch always forces a full flush.
            if (!this.urgent && this.snapshot) await this.files.check();
            const covered = this.requested;
            const allowBlocks = !this.urgent;
            this.urgent = false;
            await this.flush(allowBlocks);
            this.persisted = covered;
          } catch (error) {
            // A retry must include every in-memory change, even if export
            // reset SQLite's counters or a journal replacement failed.
            this.snapshot = undefined;
            throw saveFailure(error);
          }
        }).finally(() => { this.saving = undefined; });
      }
      await this.saving;
    }
  }

  async close(save = true): Promise<void> {
    try {
      if (save) await this.save();
      else await this.saving;
    } finally {
      this.database.close();
    }
  }
}
