import type { DeviceContext } from "./device-context.js";
import { assertProductionOpenApiUrl } from "./production-url.js";
import { createSignedOpenApiParams } from "./signing.js";
import { RequestScheduler, isRateLimitError } from "./request-scheduler.js";
import { cancellable } from "./cancellation.js";


export type OpenApiMethod =
  | "User.getUserDetail"
  | "User.getVersion"
  | "Enterprise.getListByUser"
  | "Incr.getBgsp"
  | "Incr.getGlobalNodes"
  | "Incr.getIncrGlobal"
  | "File.getList"
  | "File.mkdir"
  | "File.rename"
  | "File.move"
  | "File.syncRecycle"
  | "Sync.getUploadFileAddr"
  | "Sync.addFile"
  | "Sync.getDownloadInfo"
  | "Oauth.getAccessTokenByOauthCode";

const SIGNED_FIELDS: Record<OpenApiMethod, readonly string[]> = {
  "User.getUserDetail": ["qid", "method"],
  "User.getVersion": ["qid", "type", "method"],
  "Enterprise.getListByUser": ["qid", "cache_status", "method"],
  "Incr.getBgsp": ["qid", "method"],
  "Incr.getGlobalNodes": ["qid", "bgsp", "gsp", "count", "spnid", "method"],
  "Incr.getIncrGlobal": ["qid", "gsp", "count", "spnid", "uv", "method"],
  "File.getList": ["qid", "page", "page_size", "path", "method"],
  "File.mkdir": ["qid", "fname", "method"],
  "File.rename": ["qid", "src_name", "new_name", "method"],
  "File.move": ["qid", "src_name", "new_name", "method"],
  "File.syncRecycle": ["qid", "fname", "owner_qid", "method"],
  "Sync.getUploadFileAddr": ["fhash", "qid", "method", "fname", "fsize"],
  "Sync.addFile": ["qid", "tk", "is_createdir", "detail", "owner_qid", "method"],
  "Sync.getDownloadInfo": ["qid", "fpath", "nid", "feedback", "owner_qid", "method"],
  "Oauth.getAccessTokenByOauthCode": ["oauth_code", "method"],
};

export interface HttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  json: unknown;
  text?: string;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export class OpenApiError extends Error {
  constructor(message: string, readonly errno?: number, readonly traceId?: string, readonly status?: number) {
    super(message);
    this.name = "OpenApiError";
  }
}

interface OpenApiEnvelope<T> {
  errno: number;
  errmsg?: string;
  data?: T;
  trace_id?: string;
}

function parseOpenApiEnvelope<T>(response: HttpResponse): OpenApiEnvelope<T> | undefined {
  let value: unknown = response.json;
  // Obsidian's mobile requestUrl can expose a valid JSON body through text
  // while response.json is unavailable or throws during response decoding.
  if (value === undefined && response.text) {
    try { value = JSON.parse(response.text); } catch { return undefined; }
  }
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const errno = typeof raw.errno === "number" ? raw.errno
    : typeof raw.errno === "string" && /^-?\d+$/u.test(raw.errno.trim()) ? Number(raw.errno) : undefined;
  if (errno === undefined || !Number.isSafeInteger(errno)) return undefined;
  return { ...raw, errno } as OpenApiEnvelope<T>;
}

export interface OpenApiClientOptions {
  baseUrl: string;
  accessToken: () => string;
  qid: () => string;
  cloudToken?: () => string;
  device?: () => DeviceContext;
  accessTokenExpiresAt?: () => number;
  refreshAccessToken?: () => Promise<void>;
  signingSecret: () => string;
  transport: HttpTransport;
  retries?: number;
  scheduler?: RequestScheduler;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

export class OpenApiClient {
  private readonly scheduler: RequestScheduler;
  constructor(private readonly options: OpenApiClientOptions) {
    assertProductionOpenApiUrl(options.baseUrl);
    this.scheduler = options.scheduler ?? new RequestScheduler();
  }

  async call<T>(method: OpenApiMethod, input: Record<string, string | number | boolean | null | undefined>,
    check: () => void = () => undefined, signal?: AbortSignal): Promise<T> {
    assertProductionOpenApiUrl(this.options.baseUrl);
    const retries = this.options.retries ?? 2;
    let transientAttempt = 0;
    let refreshed = false;
    const expiresAt = this.options.accessTokenExpiresAt?.() ?? 0;
    if (expiresAt > 0 && Date.now() >= expiresAt - 60_000 && this.options.refreshAccessToken) {
      await this.options.refreshAccessToken();
      refreshed = true;
    }
    while (true) {
      check();
      const startedAt = Date.now();
      let status: number | undefined;
      try {
        const response = await this.scheduler.metadata(async () => {
          const request = this.createRequest(method, input);
          const result = await cancellable(this.options.transport({
            url: request.url,
            method: "GET",
            headers: { "Access-Token": request.accessToken, Accept: "application/json" },
          }), signal, check);
          const envelope = parseOpenApiEnvelope<T>(result);
          if (result.status === 429 || (envelope?.errno && isRateLimitError(envelope.errmsg ?? ""))) {
            // Publish cooldown before releasing the metadata queue to another request.
            this.scheduler.coolDown(transientAttempt);
          }
          return result;
        }, check);
        check();
        status = response.status;
        if (response.status === 401 && !refreshed && this.options.refreshAccessToken) {
          await this.options.refreshAccessToken();
          refreshed = true;
          continue;
        }
        if (response.status === 429 || response.status >= 500) {
          throw new OpenApiError(`OpenAPI temporary HTTP error ${response.status}`, undefined, undefined, response.status);
        }
        if (response.status < 200 || response.status >= 300) {
          throw new OpenApiError(`OpenAPI HTTP error ${response.status}`, undefined, undefined, response.status);
        }
        const envelope = parseOpenApiEnvelope<T>(response);
        if (!envelope) throw new OpenApiError("Invalid OpenAPI response");
        if (envelope.errno !== 0) {
          throw new OpenApiError(envelope.errmsg || `OpenAPI error ${envelope.errno}`, envelope.errno, envelope.trace_id);
        }
        
        return envelope.data as T;
      } catch (error) {
        const limited = isRateLimitError(error);
        const retryable = limited || (error instanceof OpenApiError && (error.status === 429 || (error.status ?? 0) >= 500));
        const traceId = error instanceof OpenApiError ? error.traceId : undefined;
        const errno = error instanceof OpenApiError ? error.errno : undefined;
        const errorStatus = error instanceof OpenApiError ? error.status ?? status : status;
        const terminal = !retryable || transientAttempt === retries;
        const retryInMs = terminal ? undefined : 250 * 2 ** transientAttempt;
        
        if (terminal) throw error;
        if (limited) await this.scheduler.wait(check);
        else {
          const until = Date.now() + retryInMs!;
          while (Date.now() < until) { check(); await delay(Math.min(100, until - Date.now())); }
        }
        transientAttempt++;
      }
    }
  }

  private createRequest(method: OpenApiMethod, input: Record<string, string | number | boolean | null | undefined>): { url: string; accessToken: string } {
    const accessToken = this.options.accessToken();
    const qid = this.options.qid();
    if (!accessToken) throw new OpenApiError("Missing OAuth access token");
    if (method !== "Oauth.getAccessTokenByOauthCode" && !qid) throw new OpenApiError("Missing qid");

    const source: Record<string, string> = { method, access_token: accessToken, qid };
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined && value !== null) source[key] = String(value);
    }
    source.sub_channel = "obsidian";
    const device = this.options.device?.();
    source.devName = device?.devName ?? "";
    source.devID = device?.devID ?? "";
    source.m2 = device?.m2 ?? "";
    if (method === "Sync.getUploadFileAddr") {
      const cloudToken = this.options.cloudToken?.() ?? "";
      if (!cloudToken) throw new OpenApiError("Missing cloud token");
      source.token = cloudToken;
      source.devtype = "ecs_openapi";
    }
    const signInput: Record<string, string> = { access_token: accessToken };
    for (const field of SIGNED_FIELDS[method]) signInput[field] = source[field] ?? "";
    const signed = createSignedOpenApiParams(signInput, this.options.signingSecret());
    const query = new URLSearchParams({ ...source, sign: signed.sign! });
    return { url: `${this.options.baseUrl}?${query.toString()}`, accessToken };
  }
}
