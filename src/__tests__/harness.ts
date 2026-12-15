import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { vi } from "vitest";
import type { XrayCloudClient } from "../client.js";
import { createServer } from "../server.js";

export type FakeXray = {
  graphql: ReturnType<typeof vi.fn>;
  restPost: ReturnType<typeof vi.fn>;
  restGet: ReturnType<typeof vi.fn>;
};

export function fakeXray(): FakeXray {
  return { graphql: vi.fn(), restPost: vi.fn(), restGet: vi.fn() };
}

export type Era = "modern" | "legacy";

/**
 * Connect a real MCP Client to the real server in-process (the handler's fetch is called
 * directly; no socket). "modern" pins the 2026-07-28 protocol, "legacy" uses the 2025 handshake.
 */
export async function connect(xray: FakeXray, era: Era = "modern") {
  const handler = createMcpHandler(() => createServer(xray as unknown as XrayCloudClient));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "test-harness", version: "0.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(transport);
  return {
    client,
    /** Call a tool and return the result (tool errors resolve with isError: true). */
    call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }),
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

/** Text of the first content block of a tool result. */
export function textOf(result: { content?: unknown }): string {
  const block = (result.content as Array<{ type: string; text?: string }> | undefined)?.[0];
  return block?.type === "text" ? (block.text ?? "") : "";
}

/** A getTestExecutions response holding the given runs (for findRun). */
export function executionWithRuns(
  runs: Array<{ id: string; key: string; steps?: Array<{ id: string; action?: string }> }>,
) {
  return {
    getTestExecutions: {
      results: [
        {
          issueId: "exec-1",
          testRuns: {
            results: runs.map((r) => ({
              id: r.id,
              status: { name: "TODO" },
              test: { jira: { key: r.key } },
              steps: (r.steps ?? []).map((s) => ({
                id: s.id,
                action: s.action ?? "",
                status: null,
                comment: null,
                actualResult: null,
              })),
            })),
          },
        },
      ],
    },
  };
}
