import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { textResult, errorResult } from "../helpers.js";

export function registerTestRunTools(server: McpServer, client: XrayCloudClient) {
  server.tool(
    "update_test_run_status",
    "Update the status of a test run within a test execution",
    {
      test_execution_key: z.string().describe("Test execution issue key"),
      test_key: z.string().describe("Test issue key"),
      status: z.enum(["PASSED", "FAILED", "TODO", "EXECUTING", "ABORTED"]).describe("New status"),
      comment: z.string().optional().describe("Comment"),
    },
    async ({ test_execution_key, test_key, status, comment }) => {
      try {
        const execData = await client.graphql<{
          getTestExecutions: {
            results: Array<{
              issueId: string;
              testRuns: {
                results: Array<{
                  id: string;
                  test: { jira: { key: string } };
                }>;
              };
            }>;
          };
        }>(
          `query ($jql: String!) {
            getTestExecutions(jql: $jql, limit: 1) {
              results {
                issueId
                testRuns(limit: 100) {
                  results {
                    id
                    test { jira(fields: ["key"]) }
                  }
                }
              }
            }
          }`,
          { jql: `key = "${test_execution_key}"` },
        );

        const exec = execData.getTestExecutions.results[0];
        if (!exec) return textResult(`Test execution ${test_execution_key} not found.`);

        const run = exec.testRuns.results.find((r) => r.test?.jira?.key === test_key);
        if (!run) {
          return textResult(`Test ${test_key} not found in execution ${test_execution_key}.`);
        }

        await client.graphql(
          `mutation ($id: String!, $status: String!) {
            updateTestRunStatus(id: $id, status: $status)
          }`,
          { id: run.id, status },
        );

        if (comment) {
          await client.graphql(
            `mutation ($id: String!, $comment: String!) {
              updateTestRunComment(id: $id, comment: $comment)
            }`,
            { id: run.id, comment },
          );
        }

        return textResult(
          `Test run for **${test_key}** in **${test_execution_key}** updated to **${status}**.`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
