import { validateWindowsPathSegment, WindowsPathError } from "./paths.js";

export const MAX_DEVICE_NAME_LENGTH = 15;

export function deviceNameValidationError(value: string): string | undefined {
  if (/[\\/<>:"|?*\x00-\x1f]/.test(value)) {
    return '设备名称不能包含 \\ / : * ? " < > | 或控制字符';
  }
  const name = value.trim().normalize("NFC");
  if (!name) return "设备名称不能为空";
  const length = [...name].length;
  if (length > MAX_DEVICE_NAME_LENGTH) {
    return `设备名称最多 ${MAX_DEVICE_NAME_LENGTH} 个字符（当前 ${length} 个）`;
  }
  try {
    validateWindowsPathSegment(name);
  } catch (error) {
    if (!(error instanceof WindowsPathError)) throw error;
    return `设备名称无效：${error.message}`;
  }
  return undefined;
}
