#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { XrayCloudClient } from "./client.js";
import { registerTestTools } from "./tools/tests.js";
import { registerTestPlanTools } from "./tools/test-plans.js";
import { registerTestExecutionTools } from "./tools/test-executions.js";
import { registerTestSetTools } from "./tools/test-sets.js";
import { registerTestRunTools } from "./tools/test-runs.js";
import { registerImportTools } from "./tools/imports.js";
import { registerExportTools } from "./tools/exports.js";

// Single source of truth for the server version: package.json (one level above dist/).
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const client = new XrayCloudClient();

const server = new McpServer({
  name: "mcp-xray-cloud",
  version,
});

registerTestTools(server, client);
registerTestPlanTools(server, client);
registerTestExecutionTools(server, client);
registerTestSetTools(server, client);
registerTestRunTools(server, client);
registerImportTools(server, client);
registerExportTools(server, client);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("mcp-xray-cloud server started");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
