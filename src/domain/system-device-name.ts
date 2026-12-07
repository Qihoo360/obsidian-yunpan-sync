/** Read only capabilities already supplied by the host; no native permissions are requested. */
export async function systemDeviceName(mobile: boolean): Promise<string | undefined> {
  if (!mobile) {
    try {
      // Electron supplies CommonJS modules; browser imports cannot load node: URLs there.
      const loadNode = (globalThis as typeof globalThis & { require?: (id: string) => unknown }).require
        ?? (typeof require === "function" ? require : undefined);
      const os = loadNode ? loadNode("os") as typeof import("node:os") : await import("node:os");
      return os.hostname();
    } catch { return undefined; }
  }
  const runtime = globalThis as typeof globalThis & {
    Capacitor?: { Plugins?: { Device?: { getInfo(): Promise<{ name?: string; model?: string }> } } };
  };
  try {
    const info = await runtime.Capacitor?.Plugins?.Device?.getInfo();
    const name = info?.name?.trim() || info?.model?.trim();
    if (name) return name;
  } catch { /* Some hosts do not expose their native Device plugin. */ }
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Android/i.test(agent)) return "Android";
  if (/iPad/i.test(agent)) return "iPad";
  if (/iPhone/i.test(agent)) return "iPhone";
  return undefined;
}
