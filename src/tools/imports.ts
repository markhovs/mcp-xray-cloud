import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, toolResult } from "../helpers.js";

const importOutput = z.object({
  testExecutionKey: z
    .string()
    .nullable()
    .describe("Key of the test execution created or updated by the import, when Xray reports one"),
  response: z.unknown().describe("Raw Xray import response"),
});

/** Format a REST import response as markdown + structured output. */
function importResult(heading: string, response: unknown) {
  // Xray Cloud answers { id, key, self }; some endpoints nest it as { testExecIssue: { key } }.
  const r = (response ?? {}) as { key?: unknown; testExecIssue?: { key?: unknown } };
  const candidate = r.key ?? r.testExecIssue?.key;
  const key = typeof candidate === "string" ? candidate : null;
  const body = typeof response === "string" ? response : JSON.stringify(response, null, 2);
  return toolResult(`${heading}:\n\`\`\`json\n${body}\n\`\`\``, { testExecutionKey: key, response });
}

/** Register a simple REST import tool. */
function registerImportTool(
  server: McpServer,
  client: XrayCloudClient,
  opts: {
    name: string;
    title: string;
    description: string;
    paramName: string;
    paramDescription: string;
    path: string;
    contentType?: string;
  },
) {
  server.registerTool(
    opts.name,
    {
      title: opts.title,
      description: opts.description,
      inputSchema: z.object({ [opts.paramName]: z.string().describe(opts.paramDescription) }),
      outputSchema: importOutput,
      // Results can target an existing execution (testExecutionKey) and overwrite its run statuses.
      annotations: ANNOTATIONS.destructive,
    },
    async (params, ctx) => {
      const body = params[opts.paramName] as string;
      const response = await client.restPost(opts.path, body, opts.contentType, { signal: ctx.mcpReq.signal });
      return importResult("Import successful", response);
    },
  );
}

export function registerImportTools(server: McpServer, client: XrayCloudClient) {
  registerImportTool(server, client, {
    name: "import_execution_results",
    title: "Import Xray JSON results",
    description: "Import test execution results in Xray JSON format",
    paramName: "results_json",
    paramDescription: 'JSON string: {"testExecutionKey":"...","tests":[{"testKey":"...","status":"PASSED"}]}',
    path: "/import/execution",
  });

  registerImportTool(server, client, {
    name: "import_cucumber_results",
    title: "Import Cucumber results",
    description: "Import Cucumber JSON test results",
    paramName: "cucumber_json",
    paramDescription: "Cucumber JSON results string",
    path: "/import/execution/cucumber",
  });

  registerImportTool(server, client, {
    name: "import_junit_results",
    title: "Import JUnit results",
    description: "Import JUnit XML test results",
    paramName: "junit_xml",
    paramDescription: "JUnit XML string",
    path: "/import/execution/junit",
    contentType: "application/xml",
  });

  registerImportTool(server, client, {
    name: "import_testng_results",
    title: "Import TestNG results",
    description: "Import TestNG XML test results",
    paramName: "testng_xml",
    paramDescription: "TestNG XML string",
    path: "/import/execution/testng",
    contentType: "application/xml",
  });

  registerImportTool(server, client, {
    name: "import_nunit_results",
    title: "Import NUnit results",
    description: "Import NUnit XML test results",
    paramName: "nunit_xml",
    paramDescription: "NUnit XML string",
    path: "/import/execution/nunit",
    contentType: "application/xml",
  });

  registerImportTool(server, client, {
    name: "import_robot_results",
    title: "Import Robot Framework results",
    description: "Import Robot Framework XML test results",
    paramName: "robot_xml",
    paramDescription: "Robot Framework output.xml string",
    path: "/import/execution/robot",
    contentType: "application/xml",
  });

  registerImportTool(server, client, {
    name: "import_behave_results",
    title: "Import Behave results",
    description: "Import Behave JSON test results",
    paramName: "behave_json",
    paramDescription: "Behave JSON results string",
    path: "/import/execution/behave",
  });

  // Feature file import is slightly different (has project_key param)
  server.registerTool(
    "import_feature_file",
    {
      title: "Import feature file",
      description: "Import a Gherkin .feature file to create/update Cucumber tests",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        feature_content: z.string().describe(".feature file content"),
      }),
      outputSchema: z.object({ response: z.unknown().describe("Raw Xray import response") }),
      annotations: ANNOTATIONS.destructive,
    },
    async ({ project_key, feature_content }, ctx) => {
      const response = await client.restPost(
        `/import/feature?projectKey=${encodeURIComponent(project_key)}`,
        feature_content,
        "text/plain",
        { signal: ctx.mcpReq.signal },
      );
      const body = typeof response === "string" ? response : JSON.stringify(response, null, 2);
      return toolResult(`Feature import successful:\n\`\`\`json\n${body}\n\`\`\``, { response });
    },
  );
}
