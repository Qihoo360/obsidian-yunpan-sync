import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";
import { systemDeviceName } from "../src/domain/system-device-name.js";

describe("system device name platform fallback", () => {
  beforeEach(() => {
    Object.assign(Platform, { isAndroidApp: false, isIosApp: false, isTablet: false });
    vi.stubGlobal("Capacitor", undefined);
    vi.stubGlobal("navigator", { get userAgent(): never { throw new Error("OS detection must use Platform"); } });
  });
  afterEach(() => {
    Object.assign(Platform, { isAndroidApp: false, isIosApp: false, isTablet: false });
    vi.unstubAllGlobals();
  });

  it.each([
    [{ isAndroidApp: true }, "Android"],
    [{ isIosApp: true }, "iPhone"],
    [{ isIosApp: true, isTablet: true }, "iPad"],
    [{}, undefined],
  ])("uses host platform flags %j when native information is absent", async (platform, expected) => {
    Object.assign(Platform, platform);
    expect(await systemDeviceName(true)).toBe(expected);
  });

  it("preserves the native name ahead of the platform fallback", async () => {
    Platform.isAndroidApp = true;
    vi.stubGlobal("Capacitor", { Plugins: { Device: { getInfo: async () => ({ name: "我的手机", model: "Pixel" }) } } });
    expect(await systemDeviceName(true)).toBe("我的手机");
  });

  it("falls back to the host platform if native information fails", async () => {
    Platform.isIosApp = true;
    vi.stubGlobal("Capacitor", { Plugins: { Device: { getInfo: async () => { throw new Error("unavailable"); } } } });
    expect(await systemDeviceName(true)).toBe("iPhone");
  });
});
