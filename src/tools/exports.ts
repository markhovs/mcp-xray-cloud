import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { textResult, errorResult, ANNOTATIONS } from "../helpers.js";

export function registerExportTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "export_cucumber_features",
    {
      title: "Export Cucumber features",
      description: "Export Cucumber feature files from Xray tests",
      inputSchema: {
        test_keys: z
          .string()
          .optional()
          .describe("Comma-separated test keys (exports all if omitted)"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_keys }) => {
      try {
        let path = "/export/cucumber";
        if (test_keys) {
          path += `?keys=${encodeURIComponent(test_keys)}`;
        }
        const result = await client.restGet(path);
        return textResult(
          typeof result === "string"
            ? result
            : `\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
