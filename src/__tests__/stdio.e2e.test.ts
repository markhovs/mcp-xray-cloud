import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("accepts evidence from the agent's temp folder even though the host passes no TMPDIR", async () => {
    // Hosts launch servers with a minimal environment (no TMPDIR); the agent writes evidence to its own
    // temp folder (on macOS the per-user /var/folders/…/T). That folder must still be allowed.
    const dir = mkdtempSync(join(tmpdir(), "xray-e2e-evidence-"));
    const file = join(dir, "step.json");
    writeFileSync(file, "{}");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: {
        ...getDefaultEnvironment(),
        XRAY_CLIENT_ID: "test-id",
        XRAY_CLIENT_SECRET: "test-secret",
        XRAY_BASE_URL: "http://127.0.0.1:9",
      },
      stderr: "ignore",
    });
    expect(getDefaultEnvironment().TMPDIR).toBeUndefined();
    const client = new Client({ name: "e2e", version: "0.0.0" });
    await client.connect(transport);
    try {
      const call = (path: string) =>
        client.callTool({
          name: "update_test_run_step",
          arguments: { test_execution_key: "E-1", test_key: "T-1", step_number: 1, evidence_paths: [path] },
        });
      // Allowed: evidence is accepted, then the (unreachable) Xray call fails.
      const ok = await call(file);
      expect(JSON.stringify(ok.content)).toContain("Cannot reach Xray");
      // Outside every allowed folder: refused before any Xray call.
      const refused = await call(fileURLToPath(new URL("../../package.json", import.meta.url)));
      expect(JSON.stringify(refused.content)).toContain("outside the allowed folders");
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
