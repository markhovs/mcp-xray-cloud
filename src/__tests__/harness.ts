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

/** Number of tools the server registers. */
export const EXPECTED_TOOL_COUNT = 55;

type Route = unknown | ((variables: Record<string, unknown>) => unknown);

/** The first field a GraphQL document selects or mutates, e.g. "getTests" or "addTestStep". */
export function rootField(query: string): string {
  return /\{\s*(\w+)/.exec(query)?.[1] ?? "";
}

/**
 * Answer fake GraphQL calls by their root field (order-independent). Each route is the value of
 * that field, or a function of the call's variables. Unrouted calls fail the test loudly.
 */
export function routeGraphql(xray: FakeXray, routes: Record<string, Route>) {
  xray.graphql.mockImplementation(async (...args: unknown[]) => {
    const query = String(args[0]);
    const variables = (args[1] ?? {}) as Record<string, unknown>;
    const data: Record<string, unknown> = {};
    // Multi-root queries (e.g. get_project_settings) get every routed root they mention.
    for (const [field, route] of Object.entries(routes)) {
      if (new RegExp(`\\b${field}\\s*\\(`).test(query) || rootField(query) === field) {
        data[field] =
          typeof route === "function" ? (route as (v: Record<string, unknown>) => unknown)(variables) : route;
      }
    }
    if (!Object.keys(data).length) throw new Error(`unrouted GraphQL call: ${rootField(query)}`);
    return data;
  });
}

/** Variables of every call to a root field, in call order. */
export function callsTo(xray: FakeXray, field: string): Array<Record<string, unknown>> {
  return xray.graphql.mock.calls
    .filter((c) => rootField(String(c[0])) === field)
    .map((c) => (c[1] ?? {}) as Record<string, unknown>);
}

/** Quoted values in a JQL string (the keys of `key = "X"` / `key in ("A", "B")`). */
export function keysInJql(jql: unknown): string[] {
  return [...String(jql).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? "");
}

/**
 * A route for key lookups (getTests, getTestExecutions, …): echoes every key in the JQL back as an
 * existing issue with issueId `id-<KEY>`, except the `missing` ones.
 */
export function echoIssues(missing: readonly string[] = []) {
  return (variables: Record<string, unknown>) => {
    const results = keysInJql(variables.jql)
      .filter((k) => !missing.includes(k))
      .map((k) => ({ issueId: `id-${k}`, jira: { key: k, summary: `Summary of ${k}`, status: "Open" } }));
    return { total: results.length, results };
  };
}

/** A getTestRun payload. */
export function aRun(id: string, steps: Array<{ id: string; action?: string }> = []) {
  return {
    id,
    status: { name: "TODO" },
    comment: null,
    startedOn: null,
    finishedOn: null,
    executedById: null,
    assigneeId: null,
    defects: [],
    evidence: [],
    steps: steps.map((s) => ({
      id: s.id,
      action: s.action ?? "",
      status: null,
      comment: null,
      actualResult: null,
      defects: [],
      evidence: [],
    })),
  };
}
