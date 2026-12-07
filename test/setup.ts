import { beforeEach, vi } from "vitest";

// Obsidian runs in a browser window; retain live timers so fake timers also work.
beforeEach(() => {
  if (typeof window === "undefined") vi.stubGlobal("window", globalThis);
});
