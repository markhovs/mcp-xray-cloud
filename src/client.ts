import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_BASE_URL = "https://xray.cloud.getxray.app";
/** On HTTP 429, retry this many times, waiting as long as Xray asks but at most MAX_RATE_LIMIT_WAIT_MS each. */
const RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Xray tokens are valid for 1 hour; refresh a little early. */
const TOKEN_TTL_MS = 50 * 60 * 1000;

interface AuthToken {
  token: string;
  expiresAt: number;
}

export interface RequestOptions {
  /** Cancels the request, e.g. when the MCP client cancels the tool call. */
  signal?: AbortSignal;
}

export class XrayCloudClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private cachedToken: AuthToken | null = null;

  constructor() {
    this.baseUrl = (process.env.XRAY_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.clientId = process.env.XRAY_CLIENT_ID ?? "";
    this.clientSecret = process.env.XRAY_CLIENT_SECRET ?? "";
    const timeout = Number(process.env.XRAY_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;

    if (!this.clientId || !this.clientSecret) {
      throw new Error("XRAY_CLIENT_ID and XRAY_CLIENT_SECRET environment variables are required");
    }
  }

  /** Combine the caller's abort signal with the request timeout. */
  private signalFor(opts?: RequestOptions): AbortSignal {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  }

  /**
   * fetch with timeout/cancellation and rate-limit handling, turning low-level network
   * failures into readable errors.
   */
  private async send(url: string, init: RequestInit, opts?: RequestOptions): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchOnce(url, init, opts);
      if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES) return res;
      const waitMs = await rateLimitWait(res);
      if (waitMs > MAX_RATE_LIMIT_WAIT_MS) {
        throw new Error(
          `Xray rate limit reached; next request allowed in ${Math.ceil(waitMs / 1000)} s. Try again later.`,
        );
      }
      await sleep(waitMs, undefined, opts?.signal ? { signal: opts.signal } : undefined);
    }
  }

  private async fetchOnce(url: string, init: RequestInit, opts?: RequestOptions): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: this.signalFor(opts) });
    } catch (err) {
      if (opts?.signal?.aborted) throw err; // cancelled by the MCP client: propagate as-is
      const e = err as Error & { cause?: { code?: string; message?: string } };
      if (e.name === "TimeoutError") {
        throw new Error(`Xray request timed out after ${this.timeoutMs} ms (${new URL(url).pathname})`);
      }
      const cause = e.cause?.code ?? e.cause?.message;
      throw new Error(`Cannot reach Xray at ${this.baseUrl}: ${e.message}${cause ? ` (${cause})` : ""}`);
    }
  }

  private async authenticate(opts?: RequestOptions): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }

    const res = await this.send(
      `${this.baseUrl}/api/v2/authenticate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }),
      },
      opts,
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Xray authentication failed (${res.status}): ${text}`);
    }

    const token = (await res.text()).replace(/^"|"$/g, "");
    this.cachedToken = { token, expiresAt: Date.now() + TOKEN_TTL_MS };
    return token;
  }

  async graphql<T = unknown>(query: string, variables?: Record<string, unknown>, opts?: RequestOptions): Promise<T> {
    const token = await this.authenticate(opts);
    const res = await this.send(
      `${this.baseUrl}/api/v2/graphql`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query, variables }),
      },
      opts,
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GraphQL request failed (${res.status}): ${text}`);
    }

    const json = (await res.json()) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };

    if (json.errors?.length) {
      throw new Error(`GraphQL errors: ${json.errors.map((e) => e.message).join(", ")}`);
    }

    return json.data as T;
  }

  async restPost(
    path: string,
    body: string,
    contentType = "application/json",
    opts?: RequestOptions,
  ): Promise<unknown> {
    const token = await this.authenticate(opts);
    const res = await this.send(
      `${this.baseUrl}/api/v2${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": contentType,
          Authorization: `Bearer ${token}`,
        },
        body,
      },
      opts,
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`REST request failed (${res.status}): ${text}`);
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async restGet(path: string, opts?: RequestOptions): Promise<unknown> {
    const token = await this.authenticate(opts);
    const res = await this.send(
      `${this.baseUrl}/api/v2${path}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      opts,
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`REST request failed (${res.status}): ${text}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return res.json();
    }
    return res.text();
  }
}

/**
 * How long a 429 asks us to wait: Xray Cloud returns `{"error":{"nextValidRequestDate": ISO}}`;
 * fall back to a standard Retry-After header, then to 1 s.
 */
async function rateLimitWait(res: Response): Promise<number> {
  const retryAfter = Number(res.headers.get("retry-after"));
  let waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000;
  try {
    const body = JSON.parse(await res.text()) as { error?: { nextValidRequestDate?: string } };
    const next = Date.parse(body.error?.nextValidRequestDate ?? "");
    if (Number.isFinite(next)) waitMs = Math.max(0, next - Date.now()) + 250;
  } catch {
    // Non-JSON body: keep the header/default wait.
  }
  return waitMs;
}
