import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, toolResult } from "../helpers.js";

export function registerExportTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "export_cucumber_features",
    {
      title: "Export Cucumber features",
      description: "Export Cucumber feature files from Xray tests",
      inputSchema: z.object({
        test_keys: z.string().optional().describe("Comma-separated test keys (exports all if omitted)"),
      }),
      outputSchema: z.object({
        features: z.string().nullable().describe("Exported feature text, when Xray returns plain text"),
        response: z.unknown().describe("Raw response, when Xray returns JSON"),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_keys }, ctx) => {
      let path = "/export/cucumber";
      if (test_keys) {
        path += `?keys=${encodeURIComponent(test_keys)}`;
      }
      const result = await client.restGet(path, { signal: ctx.mcpReq.signal });
      if (typeof result === "string") {
        return toolResult(result, { features: result, response: null });
      }
      return toolResult(`\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``, {
        features: null,
        response: result,
      });
    },
  );
}
