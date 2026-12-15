import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { EXPECTED_TOOL_COUNT } from "./harness.js";

// Exercises the shipped entrypoint (dist/index.js) exactly as an MCP host launches it.
// Run `npm run build` first; CI builds before testing.
const entry = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

describe.skipIf(!existsSync(entry))("stdio entrypoint (dist)", () => {
  it.each([
    ["auto (2026-07-28 when available)", { versionNegotiation: { mode: "auto" as const } }, "2026-07-28"],
    ["legacy 2025 handshake", {}, /^2025-/],
  ])("serves tools over stdio with %s", async (_label, options, expectedVersion) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: {
        ...getDefaultEnvironment(),
        XRAY_CLIENT_ID: "test-id",
        XRAY_CLIENT_SECRET: "test-secret",
        // Unroutable: any tool call that reaches Xray fails fast instead of hitting the real API.
        XRAY_BASE_URL: "http://127.0.0.1:9",
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "e2e", version: "0.0.0" }, options);
    await client.connect(transport);
    try {
      expect(client.getNegotiatedProtocolVersion()).toEqual(
        typeof expectedVersion === "string" ? expectedVersion : expect.stringMatching(expectedVersion),
      );
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);

      const result = await client.callTool({ name: "get_test", arguments: { test_key: "OEP-1" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Cannot reach Xray at http://127.0.0.1:9");
    } finally {
      await client.close();
    }
  });
});
