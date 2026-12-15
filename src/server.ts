import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import type { XrayCloudClient } from "./client.js";
import { registerExportTools } from "./tools/exports.js";
import { registerFolderTools } from "./tools/folders.js";
import { registerImportTools } from "./tools/imports.js";
import { registerPreconditionTools } from "./tools/preconditions.js";
import { registerProjectTools } from "./tools/project.js";
import { registerTestExecutionTools } from "./tools/test-executions.js";
import { registerTestPlanTools } from "./tools/test-plans.js";
import { registerTestRunTools } from "./tools/test-runs.js";
import { registerTestSetTools } from "./tools/test-sets.js";
import { registerTestTools } from "./tools/tests.js";

// Single source of truth for the server version: package.json (one level above src/ and dist/).
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

export const SERVER_NAME = "mcp-xray-cloud";
export const SERVER_VERSION = version;

/** Build a fully registered MCP server instance. Called once per connection by the transport. */
export function createServer(client: XrayCloudClient): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: "Xray Cloud", version: SERVER_VERSION },
    {
      instructions:
        "Tools for Xray Cloud (Jira) test management: tests and their manual steps, preconditions, test plans, sets, " +
        "executions, per-test runs (status, step results, evidence, defects, history), the test repository folders, " +
        "and result imports. Issue keys look like PROJ-123. Step numbers are 1-based as shown by get_test / " +
        "get_test_run. Projects can rename test types and statuses: get_project_settings lists the valid ones. " +
        "List tools page with start/nextStart. Every tool returns structured JSON (structuredContent) alongside a " +
        "markdown rendering. Jira fields (summary, description, labels, workflow status) are not Xray data: use a Jira tool for those.",
    },
  );

  registerProjectTools(server, client);
  registerTestTools(server, client);
  registerPreconditionTools(server, client);
  registerFolderTools(server, client);
  registerTestPlanTools(server, client);
  registerTestExecutionTools(server, client);
  registerTestSetTools(server, client);
  registerTestRunTools(server, client);
  registerImportTools(server, client);
  registerExportTools(server, client);

  return server;
}
