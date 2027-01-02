export function adapterFixture() {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>();
  return { files, folders, adapter: {
    exists: async (path: string) => files.has(path) || folders.has(path),
    stat: async (path: string) => files.has(path) ? { type: "file", size: files.get(path)!.byteLength, ctime: 0, mtime: 0 }
      : folders.has(path) ? { type: "folder", size: 0, ctime: 0, mtime: 0 } : null,
    mkdir: async (path: string) => {
      if (files.has(path)) throw new Error("ENOTDIR");
      folders.add(path);
    },
    rmdir: async (path: string, recursive = false) => {
      if (!recursive && ([...files.keys(), ...folders].some(entry => entry.startsWith(`${path}/`)))) throw new Error("not empty");
      if (recursive) {
        for (const entry of [...files.keys()]) if (entry === path || entry.startsWith(`${path}/`)) files.delete(entry);
        for (const entry of [...folders]) if (entry === path || entry.startsWith(`${path}/`)) folders.delete(entry);
      } else folders.delete(path);
    },
    rename: async (from: string, to: string) => {
      const data = files.get(from);
      if (!data || files.has(to)) throw new Error("invalid rename");
      files.set(to, data);
      files.delete(from);
    },
    remove: async (path: string) => {
      if (folders.has(path)) throw new Error("EISDIR");
      files.delete(path);
    },
    writeBinary: async (path: string, bytes: ArrayBuffer) => {
      if (folders.has(path)) throw new Error("EISDIR");
      if (path.includes("/") && !folders.has(path.slice(0, path.lastIndexOf("/")))) throw new Error("ENOENT");
      files.set(path, new Uint8Array(bytes).slice());
    },
    readBinary: async (path: string) => {
      if (!files.has(path)) throw new Error("missing");
      return files.get(path)!.slice().buffer;
    },
    list: async (path: string) => ({
      files: [...files.keys()].filter(key => key.startsWith(path ? `${path}/` : "") && !key.slice(path ? path.length + 1 : 0).includes("/")),
      folders: [...folders].filter(key => key.startsWith(path ? `${path}/` : "") && !key.slice(path ? path.length + 1 : 0).includes("/")),
    }),
  } };
}
