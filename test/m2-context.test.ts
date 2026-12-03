import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createDeviceContext } from "../src/net/device-context.js";
import { ensureDeviceId, normalizeSettings } from "../src/settings.js";
import { requestUrl } from "./obsidian.js";
import { OpenApiClient, type HttpRequest } from "../src/net/openapi-client.js";
import { createSignedOpenApiParams } from "../src/net/signing.js";
import { exchangeOAuthCode } from "../src/auth/oauth.js";
import { DesktopOAuth } from "../src/auth/oauth-desktop.js";
import { MobileOAuth } from "../src/auth/oauth-mobile.js";
import { AuthRefreshCoordinator } from "../src/auth/refresh.js";

const openApiUrl = "https://openapi.eyun.360.cn/intf.php";
const device = createDeviceContext({ deviceName: "我的电脑", deviceId: "device-42" });
const envelope = { errno: 0, data: { access_token: "access", qid: "42", token: "cloud-token", access_token_expire: 3600 } };
const response = (json: unknown) => ({ status: 200, json, text: JSON.stringify(json) });
function requested(index = 0): URLSearchParams {
  return new URL((requestUrl.mock.calls[index]![0] as { url: string }).url).searchParams;
}

describe("M2 request propagation", () => {
  beforeEach(() => requestUrl.mockReset());

  it("uses one device snapshot, overrides business M2 and keeps the existing signature", async () => {
    const transport = vi.fn(async (_request: HttpRequest) => response({ errno: 0, data: {} }));
    const context = vi.fn(() => device);
    const client = new OpenApiClient({ baseUrl: openApiUrl, accessToken: () => "access", qid: () => "42",
      device: context, signingSecret: () => "secret", transport });
    await client.call("File.rename", { src_name: "/old.md", new_name: "new.md", m2: "forged" });
    const query = new URL(transport.mock.calls[0]![0].url).searchParams;
    expect(query.get("m2")).toBe(device.m2);
    expect(query.get("devID")).toBe(device.devID);
    expect(context).toHaveBeenCalledTimes(1);
    expect(query.get("sign")).toBe(createSignedOpenApiParams({ access_token: "access", qid: "42",
      method: "File.rename", src_name: "/old.md", new_name: "new.md" }, "secret").sign);
  });

  it("does not forward business M2 when device metadata is unavailable", async () => {
    const transport = vi.fn(async (_request: HttpRequest) => response({ errno: 0, data: {} }));
    const client = new OpenApiClient({ baseUrl: openApiUrl, accessToken: () => "access", qid: () => "42",
      signingSecret: () => "secret", transport });
    await client.call("File.mkdir", { fname: "/dir", m2: "forged" });
    expect(new URL(transport.mock.calls[0]![0].url).searchParams.get("m2")).toBe("");
  });

  it.each(["login", "refresh"] as const)("passes M2 during OAuth %s", async (authAction) => {
    requestUrl.mockResolvedValue(response(envelope));
    await exchangeOAuthCode(openApiUrl, "oauth-code", { ...device, authAction });
    expect(requested().get("m2")).toBe(device.m2);
    expect(requested().get("auth_action")).toBe(authAction);
  });

  it.each(["desktop", "mobile"] as const)("passes M2 through the real %s OAuth completion", async (surface) => {
    requestUrl.mockResolvedValueOnce(response({ oauth_code: "oauth-code" })).mockResolvedValueOnce(response(envelope));
    const pending = { state: "state", verifier: "verifier", clientId: "client", createdAt: Date.now(), issuer: "https://mcp.yunpan.com" };
    const params = { action: "yunpan-sync", state: "state", code: "code" };
    if (surface === "desktop") await new DesktopOAuth("production", openApiUrl, device).complete(params, { ...pending, flow: "desktop" });
    else await new MobileOAuth("production", openApiUrl, undefined, undefined, device).complete(params, pending);
    expect(requestUrl).toHaveBeenCalledTimes(2);
    expect(requested(1).get("m2")).toBe(device.m2);
    expect(requested(1).get("auth_action")).toBe("login");
  });

  it("retains the login M2 when the refresh coordinator renews credentials", async () => {
    requestUrl.mockResolvedValue(response(envelope));
    const auth = await exchangeOAuthCode(openApiUrl, "oauth-code", device);
    const setAuth = vi.fn();
    await new AuthRefreshCoordinator(() => auth, setAuth,
      (code) => exchangeOAuthCode(openApiUrl, code, { ...device, authAction: "refresh" })).refresh();
    expect(requested(0).get("m2")).toBe(device.m2);
    expect(requested(1).get("m2")).toBe(device.m2);
    expect(setAuth).toHaveBeenCalledOnce();
  });
});


describe("M2 device identity", () => {
  it.each([
    ["abc", "900150983cd24fb0d6963f7d28e17f72"],
    ["device-42", "a7d3d8dde1a94258da084d4cb74a9f3c"],
    ["设备-42", createHash("md5").update("设备-42").digest("hex")],
  ])("derives the expected lowercase MD5 for %s", (deviceId, expected) => {
    expect(createDeviceContext({ deviceName: "电脑", deviceId }).m2).toBe(expected);
  });

  it("keeps M2 across settings reload and device rename without persisting it", () => {
    const settings = normalizeSettings({ deviceId: "device-42", deviceName: "电脑" }, false);
    const first = createDeviceContext(settings);
    const reloaded = normalizeSettings(JSON.parse(JSON.stringify(settings)), false);
    expect(ensureDeviceId(reloaded, () => "replacement")).toBe(false);
    reloaded.deviceName = "改名";
    expect(createDeviceContext(reloaded).m2).toBe(first.m2);
    expect(settings).not.toHaveProperty("m2");
    expect(reloaded).not.toHaveProperty("m2");
  });

  it("changes M2 when cleared configuration creates a new device identity", () => {
    const settings = normalizeSettings({ deviceId: "device-42" }, false);
    const original = createDeviceContext(settings).m2;
    settings.deviceId = "";
    expect(ensureDeviceId(settings, () => "another-device")).toBe(true);
    expect(createDeviceContext(settings).m2).not.toBe(original);
  });
});
