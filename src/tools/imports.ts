import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { textResult, errorResult, ANNOTATIONS } from "../helpers.js";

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
      inputSchema: { [opts.paramName]: z.string().describe(opts.paramDescription) },
      // Results can target an existing execution (testExecutionKey) and overwrite its run statuses.
      annotations: ANNOTATIONS.destructive,
    },
    async (params) => {
      try {
        const body = params[opts.paramName] as string;
        const result = await client.restPost(opts.path, body, opts.contentType);
        return textResult(
          `Import successful:\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

export function registerImportTools(server: McpServer, client: XrayCloudClient) {
  registerImportTool(server, client, {
    name: "import_execution_results",
    title: "Import Xray JSON results",
    description: "Import test execution results in Xray JSON format",
    paramName: "results_json",
    paramDescription:
      'JSON string: {"testExecutionKey":"...","tests":[{"testKey":"...","status":"PASSED"}]}',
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
      inputSchema: {
        project_key: z.string().describe("Target project key"),
        feature_content: z.string().describe(".feature file content"),
      },
      annotations: ANNOTATIONS.destructive,
    },
    async ({ project_key, feature_content }) => {
      try {
        const result = await client.restPost(
          `/import/feature?projectKey=${encodeURIComponent(project_key)}`,
          feature_content,
          "text/plain",
        );
        return textResult(
          `Feature import successful:\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
