import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudIdentityUnavailableError, OpenApiClient, type HttpResponse } from "../src/net/openapi-client.js";

afterEach(() => vi.useRealTimers());

function clientWithResponses(responses: HttpResponse[], onCloudIdentityRetry?: (attempt: number, maxAttempts: number) => void) {
  let index = 0;
  const transport = vi.fn(async (): Promise<HttpResponse> => responses[Math.min(index++, responses.length - 1)]!);
  const client = new OpenApiClient({
    baseUrl: "https://openapi.eyun.360.cn/intf.php",
    accessToken: () => "access",
    qid: () => "42",
    signingSecret: () => "secret",
    transport,
    onCloudIdentityRetry,
  });
  return { client, transport };
}

const success = (): HttpResponse => ({ status: 200, json: { errno: 0, data: { ok: true } } });
const identityFailure = (): HttpResponse => ({ status: 200, json: { errno: 314, errmsg: "eid invalid", trace_id: "trace-314" } });

describe("OpenAPI cloud identity recovery", () => {
  it.each([2, 3, 4])("recovers when request %i succeeds", async (successAt) => {
    vi.useFakeTimers();
    const { client, transport } = clientWithResponses([
      ...Array.from({ length: successAt - 1 }, identityFailure), success(),
    ]);
    const pending = client.call("User.getVersion", {});
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ ok: true });
    expect(transport).toHaveBeenCalledTimes(successAt);
  });

  it("stops after the initial request plus three identity retries", async () => {
    vi.useFakeTimers();
    const { client, transport } = clientWithResponses([identityFailure()]);
    const pending = client.call("File.getList", { path: "/", page: 1, page_size: 1 });
    const rejection = expect(pending).rejects.toBeInstanceOf(CloudIdentityUnavailableError);
    await vi.runAllTimersAsync();
    await rejection;
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("does not replay a write after an identity failure", async () => {
    const { client, transport } = clientWithResponses([identityFailure()]);
    await expect(client.call("File.move", { src_name: "/a", new_name: "/b" }))
      .rejects.toBeInstanceOf(CloudIdentityUnavailableError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("treats an eid-invalid message as the same recoverable identity failure", async () => {
    vi.useFakeTimers();
    const { client, transport } = clientWithResponses([
      { status: 200, json: { errno: 0, errmsg: "eid invalid" } }, success(),
    ]);
    const pending = client.call("User.getVersion", {});
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ ok: true });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("shares one recovery wait across concurrent calls", async () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const { client, transport } = clientWithResponses([
      identityFailure(), identityFailure(), success(), success(),
    ], onRetry);
    const pending = Promise.all([
      client.call("User.getVersion", {}),
      client.call("File.getList", { path: "/", page: 1, page_size: 1 }),
    ]);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(transport).toHaveBeenCalledTimes(4);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("interrupts the identity wait when its AbortSignal is cancelled", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { client, transport } = clientWithResponses([identityFailure(), success()]);
    const pending = client.call("User.getVersion", {}, undefined, controller.signal);
    const rejection = expect(pending).rejects.toThrow("请求已取消");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("interrupts the identity wait when the caller is cancelled", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const { client, transport } = clientWithResponses([identityFailure(), success()]);
    const pending = client.call("User.getVersion", {}, () => {
      if (cancelled) throw new Error("cancelled");
    });
    await vi.advanceTimersByTimeAsync(0);
    cancelled = true;
    const rejection = expect(pending).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
