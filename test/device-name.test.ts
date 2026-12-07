import { describe, expect, it } from "vitest";
import { deviceNameValidationError } from "../src/domain/device-name.js";
import { createDefaultDeviceName } from "../src/settings.js";

describe("device name validation", () => {
  it.each(["我的电脑", "My Mac-01", "a".repeat(15), "名".repeat(15), "𠮷".repeat(15), "e\u0301".repeat(15), "  我的电脑  "])("accepts a compatible name of at most fifteen characters: %s", name => {
    expect(deviceNameValidationError(name)).toBeUndefined();
  });

  it.each(["a".repeat(16), "名".repeat(16), "𠮷".repeat(16)])("reports names exceeding fifteen characters: %s", name => {
    expect(deviceNameValidationError(name)).toBe("设备名称最多 15 个字符（当前 16 个）");
  });

  it.each([...'/\\:*?"<>|', "\0", "\n", "\t", "\u001f"])("rejects unsupported filename characters: %j", character => {
    expect(deviceNameValidationError(`电脑${character}`)).toContain("设备名称不能包含");
  });

  it.each(["", "  "])("reports empty names: %j", name => {
    expect(deviceNameValidationError(name)).toBe("设备名称不能为空");
  });

  it.each(["电脑😀", "CON", "nul.txt", "电脑."])("rejects other incompatible filename names: %s", name => {
    expect(deviceNameValidationError(name)).toContain("设备名称无效");
  });

  it.each(["MacBook-Pro.local", "非常非常长的中文设备名称用于测试", "电脑😀", "电脑/测试", "电脑\n"])("generates a valid short default while preserving the device suffix: %j", hostname => {
    const name = createDefaultDeviceName("device-abc123", false, hostname);
    expect(deviceNameValidationError(name)).toBeUndefined();
    expect([...name].length).toBeLessThanOrEqual(15);
    expect(name.endsWith("-abc123")).toBe(true);
  });
});
