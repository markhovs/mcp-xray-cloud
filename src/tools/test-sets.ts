import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult } from "../helpers.js";

export function registerTestSetTools(server: McpServer, client: XrayCloudClient) {
  server.tool(
    "list_test_sets",
    "List test sets in a project",
    {
      project_key: z.string().describe("Jira project key"),
      limit: z.number().min(1).max(100).default(50).describe("Max results"),
    },
    async ({ project_key, limit }) => {
      try {
        const data = await client.graphql<{
          getTestSets: {
            total: number;
            results: Array<{
              issueId: string;
              jira: { key: string; summary: string; status: string };
            }>;
          };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTestSets(jql: $jql, limit: $limit) {
              total
              results {
                issueId
                jira(fields: ["key", "summary", "status"])
              }
            }
          }`,
          { jql: `project = "${project_key}"`, limit },
        );

        const sets = data.getTestSets.results;
        if (!sets.length) return textResult("No test sets found.");

        const lines = sets.map(
          (s) => `- **${s.jira.key}**: ${s.jira.summary} (${s.jira.status})`,
        );
        return textResult(
          `Found ${data.getTestSets.total} test sets (showing ${sets.length}):\n\n${lines.join("\n")}`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "get_test_set",
    "Get test set details with associated tests",
    {
      test_set_key: z.string().describe("Test set issue key"),
    },
    async ({ test_set_key }) => {
      try {
        const data = await client.graphql<{
          getTestSets: {
            results: Array<{
              issueId: string;
              jira: Record<string, unknown>;
              tests: {
                total: number;
                results: Array<{
                  issueId: string;
                  jira: { key: string; summary: string; status: string };
                }>;
              };
            }>;
          };
        }>(
          `query ($jql: String!) {
            getTestSets(jql: $jql, limit: 1) {
              results {
                issueId
                jira(fields: ["key", "summary", "description", "status"])
                tests(limit: 100) {
                  total
                  results {
                    issueId
                    jira(fields: ["key", "summary", "status"])
                  }
                }
              }
            }
          }`,
          { jql: `key = "${test_set_key}"` },
        );

        const set = data.getTestSets.results[0];
        if (!set) return textResult(`Test set ${test_set_key} not found.`);

        let md = `# ${str(set.jira.key)}: ${str(set.jira.summary)}\n\n`;
        md += `- **Status**: ${str(set.jira.status)}\n`;

        md += `\n## Tests (${set.tests.total})\n`;
        if (set.tests.results.length) {
          set.tests.results.forEach((t) => {
            md += `- **${str(t.jira.key)}**: ${str(t.jira.summary)} (${str(t.jira.status)})\n`;
          });
        } else {
          md += "_No tests associated._\n";
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
