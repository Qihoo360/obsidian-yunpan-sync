// node scripts/benchmark-snapshots.mjs [source directory] [padding MiB] [rounds]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";

const source = resolve(process.argv[2] ?? "src");
const padding = Number(process.argv[3] ?? 8);
const rounds = Number(process.argv[4] ?? 3);
assert(Number.isSafeInteger(padding) && padding > 0 && padding <= 128);
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 10);
const bundle = buildSync({
  stdin: { contents: `
    export { DatabasePersistence } from "./storage/persistence.ts";
    export { TaskRunner } from "./sync/task-runner.ts";
    export { UploadMachine } from "./transfer/upload.ts";
    export { DownloadMachine } from "./transfer/download.ts";
    export { DownloadCache } from "./transfer/download-cache.ts";
    export { cloudFileHashes, CLOUD_BLOCK_SIZE } from "./transfer/hashes.ts";
  `, resolveDir: source, loader: "ts" },
  nodePaths: [resolve("node_modules")], bundle: true, platform: "node", format: "cjs", write: false,
  external: ["obsidian", "sql.js"],
});

const require = createRequire(import.meta.url);
const mod = { exports: {} };
globalThis.window = globalThis;
let writes = [];
// Count logical bytes passed to native snapshot handles, separate from the download cache.
const native = { ...fs, async open(path, ...args) {
  const handle = await fs.open(path, ...args);
  const write = handle.writeFile.bind(handle);
  handle.writeFile = async bytes => {
    await write(bytes);
    writes.push({ main: path.endsWith("/sync.sqlite.tmp") || path.endsWith("\\sync.sqlite.tmp"), size: bytes.byteLength });
  };
  return handle;
} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(mod, mod.exports, id => {
  if (id === "obsidian") return { Platform: { isDesktopApp: true } };
  if (id === "fs/promises") return native;
  if (id.endsWith(".wasm")) return readFileSync(require.resolve(id));
  return require(id);
});
const { DatabasePersistence, TaskRunner, UploadMachine, DownloadMachine,
  DownloadCache, cloudFileHashes, CLOUD_BLOCK_SIZE } = mod.exports;

const blocks = 19;
const data = new Uint8Array(blocks * CLOUD_BLOCK_SIZE);
for (let i = 0; i < blocks; i++) data.fill(i + 1, i * CLOUD_BLOCK_SIZE, (i + 1) * CLOUD_BLOCK_SIZE);
const { fileHash } = await cloudFileHashes(data);
const endpoint = "https://dl1.yunpan.360.cn/intf.php";

async function run(scenario) {
  const root = await fs.mkdtemp(join(tmpdir(), "yunpan-bench-"));
  const adapter = {
    getBasePath: () => root,
    stat: async path => {
      try { return { type: (await fs.stat(join(root, path))).isDirectory() ? "folder" : "file" }; }
      catch (error) { if (error.code !== "ENOENT") throw error; return null; }
    },
    mkdir: path => fs.mkdir(join(root, path)),
    writeBinary: (path, bytes) => fs.writeFile(join(root, path), new Uint8Array(bytes)),
    remove: path => fs.unlink(join(root, path)),
    rmdir: path => fs.rmdir(join(root, path)),
    list: async path => ({ files: (await fs.readdir(join(root, path))).map(name => path + "/" + name), folders: [] }),
  };
  try {
    const p = await DatabasePersistence.open(adapter, "");
    const db = p.database;
    db.db.run("INSERT INTO sync_base_content VALUES ('padding.md','unused',zeroblob(?))", [padding * 1024 ** 2]);
    const kinds = scenario === "transfer" ? ["upload", "download"] : scenario === "critical" ? Array(5).fill("rename") : [];
    for (const [i, kind] of kinds.entries()) db.enqueue({ kind, path: i + ".bin", id: String(i), payload: {} });
    await p.save();
    assert.equal(writes.at(-1)?.main, true);
    writes = [];
    let uploads = 0, downloads = 0, commits = 0;
    const checkpoint = block => p.save(block);
    const store = {
      async callJson(method, params, bytes) {
        if (method === "Upload.request") return { tid: "synthetic" };
        if (method === "Upload.commit") return { tk: "final" };
        assert.equal(method, "Upload.block");
        assert.equal(params.bidx, ++uploads);
        assert.deepEqual(bytes, data.subarray(params.boffset, params.boffset + params.bsize));
        return {};
      },
      async download(method, params, { start, end }) {
        downloads++;
        return data.slice(start, end + 1);
      },
    };
    const api = { async call(method, params) {
      if (method === "Sync.getDownloadInfo") return { https: endpoint, fhash: fileHash, fsize: data.length, chunk_size: CLOUD_BLOCK_SIZE };
      if (method === "Sync.getUploadFileAddr") return { https: endpoint, tk: "initial" };
      assert.equal(method, "Sync.addFile");
      assert.equal(params.tk, "final");
      commits++;
      return {};
    } };
    const runner = new TaskRunner(db, {
      upload: task => new UploadMachine(api, () => store, db, undefined, checkpoint)
        .upload({ path: task.path, transferId: task.id, data, ctime: 0, mtime: 0 }),
      async download(task) {
        const resume = new DownloadCache(adapter, db, "bench", task.id, checkpoint);
        const result = await new DownloadMachine(api, () => store).download({ path: task.path, resume });
        assert.deepEqual(result, data);
        await resume.clear();
      },
      rename: async () => {},
    }, { checkpoint, propagateErrors: true });
    const start = performance.now();
    if (scenario === "unchanged") {
      for (let i = 0; i < 10; i++) await p.save();
    } else {
      for (const kind of kinds) assert.equal(await runner.runOne(), true, kind);
      if (scenario === "transfer") {
        db.setLastSuccessfulSync(123);
        await p.save();
        await p.save();
        await p.close();
      }
    }
    const ms = Math.round((performance.now() - start) * 10) / 10;
    if (scenario !== "transfer") await p.close(false);
    else assert.deepEqual([uploads, downloads, commits], [blocks, blocks, 1]);
    const reopened = await DatabasePersistence.open(adapter, "");
    const restored = reopened.database;
    assert.equal(restored.db.exec("SELECT COUNT(*) FROM tasks WHERE state='done'")[0].values[0][0], kinds.length);
    assert.equal(restored.getLastSuccessfulSync(), scenario === "transfer" ? 123 : undefined);
    assert.equal(restored.getTransferSession("0"), undefined);
    assert.equal(restored.downloadStates().length, 0);
    await reopened.close(false);
    const full = writes.filter(w => w.main);
    const bytes = writes.reduce((sum, w) => sum + w.size, 0);
    console.log(JSON.stringify({ padding, scenario, full: full.length, small: writes.length - full.length,
      smallBytes: bytes - full.reduce((sum, w) => sum + w.size, 0), bytes, ms }));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

for (let i = 0; i < rounds; i++) {
  for (const scenario of ["transfer", "unchanged", "critical"]) await run(scenario);
}
