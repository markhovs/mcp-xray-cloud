import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { buildSchema, getVariableValues, Kind, parse, validate } from "graphql";
import { type Mock, vi } from "vitest";
import type { XrayCloudClient } from "../client.js";
import { createServer } from "../server.js";

type AnyFn = (...args: unknown[]) => unknown;
export type FakeXray = { graphql: Mock<AnyFn>; restPost: Mock<AnyFn>; restGet: Mock<AnyFn> };

export function fakeXray(): FakeXray {
  return { graphql: vi.fn(), restPost: vi.fn(), restGet: vi.fn() };
}

/** Xray Cloud's real GraphQL schema (schema/xray.graphql, fetched by introspection). */
const xraySchema = buildSchema(readFileSync(new URL("../../schema/xray.graphql", import.meta.url), "utf8"));

/** Schema violations seen during the current test; tests assert this stays empty. */
export const schemaViolations: string[] = [];

/**
 * Validate a GraphQL document and its variables against Xray's schema, like the real API would.
 * Catches unknown fields/arguments/types and mismatched variable types that canned responses hide.
 */
export function checkAgainstXraySchema(query: string, variables?: Record<string, unknown>): string[] {
  let doc: ReturnType<typeof parse>;
  try {
    doc = parse(query);
  } catch (err) {
    return [`parse: ${(err as Error).message}`];
  }
  const errors = validate(xraySchema, doc).map((e) => e.message);
  // Without variables (static scan) only the document shape is checked.
  if (variables === undefined) return errors;
  for (const def of doc.definitions) {
    if (def.kind !== Kind.OPERATION_DEFINITION) continue;
    const coerced = getVariableValues(xraySchema, def.variableDefinitions ?? [], variables);
    if ("errors" in coerced && coerced.errors) errors.push(...coerced.errors.map((e) => e.message));
  }
  return errors;
}

export type Era = "modern" | "legacy";

/**
 * Connect a real MCP Client to the real server in-process (the handler's fetch is called
 * directly; no socket). "modern" pins the 2026-07-28 protocol, "legacy" uses the 2025 handshake.
 */
export async function connect(xray: FakeXray, era: Era = "modern") {
  // Every GraphQL call the server makes is checked against the real schema before the canned reply.
  const checked = {
    ...xray,
    graphql: (query: string, variables?: Record<string, unknown>, opts?: unknown) => {
      for (const e of checkAgainstXraySchema(query, variables ?? {})) schemaViolations.push(e);
      return xray.graphql(query, variables, opts);
    },
  };
  const handler = createMcpHandler(() => createServer(checked as unknown as XrayCloudClient));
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
