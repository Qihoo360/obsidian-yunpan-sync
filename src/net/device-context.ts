import type { PluginSettings } from "../settings.js";
import { md5 } from "./signing.js";

export interface DeviceContext {
  devName?: string;
  devID?: string;
  m2?: string;
}

/** Derived from the persisted plugin identity; never persisted separately. */
export function createDeviceContext(settings: Pick<PluginSettings, "deviceName" | "deviceId">): Required<DeviceContext> {
  return { devName: settings.deviceName, devID: settings.deviceId, m2: md5(settings.deviceId) };
}
