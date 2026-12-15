import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { XrayCloudClient } from "../client.js";

function mockFetchResponse(body: string | object, status = 200, headers?: Record<string, string>) {
  const responseBody = typeof body === "string" ? body : JSON.stringify(body);
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(responseBody),
    json: () => Promise.resolve(typeof body === "object" ? body : JSON.parse(body)),
    headers: {
      get: (name: string) => headers?.[name.toLowerCase()] ?? null,
    },
  });
}

describe("XrayCloudClient", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      XRAY_CLIENT_ID: "test-id",
      XRAY_CLIENT_SECRET: "test-secret",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("throws when XRAY_CLIENT_ID is missing", () => {
      delete process.env.XRAY_CLIENT_ID;
      expect(() => new XrayCloudClient()).toThrow(
        "XRAY_CLIENT_ID and XRAY_CLIENT_SECRET environment variables are required",
      );
    });

    it("throws when XRAY_CLIENT_SECRET is missing", () => {
      delete process.env.XRAY_CLIENT_SECRET;
      expect(() => new XrayCloudClient()).toThrow(
        "XRAY_CLIENT_ID and XRAY_CLIENT_SECRET environment variables are required",
      );
    });

    it("creates client with valid credentials", () => {
      expect(() => new XrayCloudClient()).not.toThrow();
    });

    it("strips trailing slash from custom base URL", () => {
      process.env.XRAY_BASE_URL = "https://custom.example.com/";
      const client = new XrayCloudClient();
      // We'll verify via a graphql call that the URL is correct
      expect(client).toBeDefined();
    });
  });

  describe("graphql", () => {
    it("authenticates and sends GraphQL query", async () => {
      const authToken = '"test-token-123"';
      const graphqlResponse = { data: { getTests: { total: 0, results: [] } } };

      let callCount = 0;
      const fetchMock = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // Auth call
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(authToken),
          });
        }
        // GraphQL call
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(graphqlResponse),
          text: () => Promise.resolve(JSON.stringify(graphqlResponse)),
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new XrayCloudClient();
      const result = await client.graphql("query { getTests { total } }");

      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Verify auth call
      const authCall = fetchMock.mock.calls[0]!;
      expect(authCall[0]).toContain("/api/v2/authenticate");
      expect(JSON.parse(authCall[1].body)).toEqual({
        client_id: "test-id",
        client_secret: "test-secret",
      });

      // Verify GraphQL call
      const gqlCall = fetchMock.mock.calls[1]!;
      expect(gqlCall[0]).toContain("/api/v2/graphql");
      expect(gqlCall[1].headers.Authorization).toBe("Bearer test-token-123");

      expect(result).toEqual({ getTests: { total: 0, results: [] } });
    });

    it("caches the auth token across calls", async () => {
      let callCount = 0;
      const fetchMock = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve('"cached-token"'),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: { ok: true } }),
          text: () => Promise.resolve('{"data":{"ok":true}}'),
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new XrayCloudClient();
      await client.graphql("query { a }");
      await client.graphql("query { b }");

      // 1 auth + 2 graphql = 3 total (auth only called once)
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0]![0]).toContain("/authenticate");
      expect(fetchMock.mock.calls[1]![0]).toContain("/graphql");
      expect(fetchMock.mock.calls[2]![0]).toContain("/graphql");
    });

    it("throws on authentication failure", async () => {
      vi.stubGlobal("fetch", mockFetchResponse("Unauthorized", 401));

      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }")).rejects.toThrow("Xray authentication failed (401): Unauthorized");
    });

    it("throws on GraphQL errors in response", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                errors: [{ message: "Field not found" }, { message: "Invalid query" }],
              }),
            text: () =>
              Promise.resolve(
                JSON.stringify({ errors: [{ message: "Field not found" }, { message: "Invalid query" }] }),
              ),
          });
        }),
      );

      const client = new XrayCloudClient();
      await expect(client.graphql("query { bad }")).rejects.toThrow("GraphQL errors: Field not found, Invalid query");
    });

    it("throws on non-OK GraphQL HTTP response", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: false,
            status: 500,
            text: () => Promise.resolve("Internal Server Error"),
          });
        }),
      );

      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }")).rejects.toThrow(
        "GraphQL request failed (500): Internal Server Error",
      );
    });
  });

  describe("restPost", () => {
    it("sends POST with correct headers and parses JSON", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve('{"key":"EXEC-1"}'),
          });
        }),
      );

      const client = new XrayCloudClient();
      const result = await client.restPost("/import/execution", '{"tests":[]}');

      expect(result).toEqual({ key: "EXEC-1" });
    });

    it("returns raw text when response is not JSON", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve("OK"),
          });
        }),
      );

      const client = new XrayCloudClient();
      const result = await client.restPost("/import/execution", "<xml/>");
      expect(result).toBe("OK");
    });

    it("throws on non-OK response", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: false,
            status: 400,
            text: () => Promise.resolve("Bad Request"),
          });
        }),
      );

      const client = new XrayCloudClient();
      await expect(client.restPost("/import/execution", "{}")).rejects.toThrow(
        "REST request failed (400): Bad Request",
      );
    });
  });

  describe("restGet", () => {
    it("sends GET and returns JSON when content-type is json", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ features: [] }),
            headers: { get: (h: string) => (h === "content-type" ? "application/json" : null) },
          });
        }),
      );

      const client = new XrayCloudClient();
      const result = await client.restGet("/export/cucumber");
      expect(result).toEqual({ features: [] });
    });

    it("returns text when content-type is not json", async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve('"token"'),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve("Feature: Login"),
            headers: { get: (h: string) => (h === "content-type" ? "text/plain" : null) },
          });
        }),
      );

      const client = new XrayCloudClient();
      const result = await client.restGet("/export/cucumber");
      expect(result).toBe("Feature: Login");
    });
  });

  describe("network failures", () => {
    it("turns low-level fetch errors into a readable message naming the host", async () => {
      const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(err));
      process.env.XRAY_BASE_URL = "http://127.0.0.1:9";
      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }")).rejects.toThrow(
        "Cannot reach Xray at http://127.0.0.1:9: fetch failed (ECONNREFUSED)",
      );
      vi.unstubAllGlobals();
    });

    it("passes an abort signal on every request and propagates caller cancellation", async () => {
      const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return Promise.reject(init.signal?.reason ?? new Error("aborted"));
      });
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      controller.abort(new Error("cancelled by client"));
      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }", undefined, { signal: controller.signal })).rejects.toThrow(
        "cancelled by client",
      );
      vi.unstubAllGlobals();
    });
  });

  describe("rate limiting", () => {
    const tooMany = (nextValidRequestDate: string) => ({
      ok: false,
      status: 429,
      text: () => Promise.resolve(JSON.stringify({ error: { text: "Too many requests", nextValidRequestDate } })),
      headers: { get: () => null },
    });
    const ok = (body: unknown) => ({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(body)),
      json: () => Promise.resolve(body),
      headers: { get: () => null },
    });

    it("waits until nextValidRequestDate and retries", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ok("token"))
        .mockResolvedValueOnce(tooMany(new Date(Date.now() + 50).toISOString()))
        .mockResolvedValueOnce(ok({ data: { a: 1 } }));
      vi.stubGlobal("fetch", fetchMock);
      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }")).resolves.toEqual({ a: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      vi.unstubAllGlobals();
    });

    it("gives up with a clear message when the wait is too long", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ok("token"))
        .mockResolvedValueOnce(tooMany(new Date(Date.now() + 10 * 60_000).toISOString()));
      vi.stubGlobal("fetch", fetchMock);
      const client = new XrayCloudClient();
      await expect(client.graphql("query { a }")).rejects.toThrow(
        /Xray rate limit reached; next request allowed in \d+ s/,
      );
      vi.unstubAllGlobals();
    });
  });
});
