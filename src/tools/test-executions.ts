import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult } from "../helpers.js";

export function registerTestExecutionTools(server: McpServer, client: XrayCloudClient) {
  server.tool(
    "list_test_executions",
    "List test executions in a project",
    {
      project_key: z.string().describe("Jira project key"),
      limit: z.number().min(1).max(100).default(50).describe("Max results"),
    },
    async ({ project_key, limit }) => {
      try {
        const data = await client.graphql<{
          getTestExecutions: {
            total: number;
            results: Array<{
              issueId: string;
              jira: { key: string; summary: string; status: string };
            }>;
          };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTestExecutions(jql: $jql, limit: $limit) {
              total
              results {
                issueId
                jira(fields: ["key", "summary", "status"])
              }
            }
          }`,
          { jql: `project = "${project_key}"`, limit },
        );

        const execs = data.getTestExecutions.results;
        if (!execs.length) return textResult("No test executions found.");

        const lines = execs.map(
          (e) => `- **${str(e.jira.key)}**: ${str(e.jira.summary)} (${str(e.jira.status)})`,
        );
        return textResult(
          `Found ${data.getTestExecutions.total} test executions (showing ${execs.length}):\n\n${lines.join("\n")}`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "get_test_execution",
    "Get test execution details with test runs",
    {
      test_execution_key: z.string().describe("Test execution issue key"),
    },
    async ({ test_execution_key }) => {
      try {
        const data = await client.graphql<{
          getTestExecutions: {
            results: Array<{
              issueId: string;
              jira: Record<string, unknown>;
              testRuns: {
                total: number;
                results: Array<{
                  id: string;
                  status: { name: string };
                  test: { jira: { key: string; summary: string } };
                  comment: string;
                  defects: string[];
                  executedById: string;
                  startedOn: string;
                  finishedOn: string;
                }>;
              };
            }>;
          };
        }>(
          `query ($jql: String!) {
            getTestExecutions(jql: $jql, limit: 1) {
              results {
                issueId
                jira(fields: ["key", "summary", "description", "status", "assignee", "created", "updated"])
                testRuns(limit: 100) {
                  total
                  results {
                    id
                    status { name }
                    test { jira(fields: ["key", "summary"]) }
                    comment
                    defects
                    executedById
                    startedOn
                    finishedOn
                  }
                }
              }
            }
          }`,
          { jql: `key = "${test_execution_key}"` },
        );

        const exec = data.getTestExecutions.results[0];
        if (!exec) return textResult(`Test execution ${test_execution_key} not found.`);

        let md = `# ${str(exec.jira.key)}: ${str(exec.jira.summary)}\n\n`;
        md += `- **Status**: ${str(exec.jira.status)}\n`;
        if (exec.jira.assignee) md += `- **Assignee**: ${str(exec.jira.assignee)}\n`;

        md += `\n## Test Runs (${exec.testRuns.total})\n`;
        if (exec.testRuns.results.length) {
          exec.testRuns.results.forEach((r) => {
            md += `- **${r.test?.jira?.key ?? "?"}**: ${r.test?.jira?.summary ?? "?"} — **${r.status?.name ?? "?"}**`;
            if (r.comment) md += ` | ${r.comment}`;
            md += "\n";
          });
        } else {
          md += "_No test runs._\n";
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "create_test_execution",
    "Create a new test execution",
    {
      project_key: z.string().describe("Target project key"),
      summary: z.string().describe("Execution title"),
      description: z.string().optional().describe("Description"),
      test_plan_key: z.string().optional().describe("Associate with test plan"),
      test_environments: z.string().optional().describe("Comma-separated test environments"),
    },
    async ({ project_key, summary, description, test_plan_key, test_environments }) => {
      try {
        const jira: Record<string, unknown> = {
          summary,
          project: { key: project_key },
        };
        if (description) jira.description = description;

        const variables: Record<string, unknown> = { jira };

        if (test_plan_key) {
          const lookup = await client.graphql<{
            getTestPlans: { results: Array<{ issueId: string }> };
          }>(
            `query ($jql: String!) { getTestPlans(jql: $jql, limit: 1) { results { issueId } } }`,
            { jql: `key = "${test_plan_key}"` },
          );
          if (lookup.getTestPlans.results[0]) {
            variables.testPlanId = lookup.getTestPlans.results[0].issueId;
          }
        }

        if (test_environments) {
          variables.testEnvironments = test_environments.split(",").map((e) => e.trim());
        }

        const mutation = variables.testPlanId
          ? `mutation ($jira: JSON!, $testPlanId: String, $testEnvironments: [String]) {
              createTestExecution(jira: $jira, testPlanId: $testPlanId, testEnvironments: $testEnvironments) {
                testExecution { issueId jira(fields: ["key", "summary"]) }
                warnings
              }
            }`
          : `mutation ($jira: JSON!, $testEnvironments: [String]) {
              createTestExecution(jira: $jira, testEnvironments: $testEnvironments) {
                testExecution { issueId jira(fields: ["key", "summary"]) }
                warnings
              }
            }`;

        const data = await client.graphql<{
          createTestExecution: {
            testExecution: { issueId: string; jira: { key: string; summary: string } };
            warnings: string[];
          };
        }>(mutation, variables);

        const te = data.createTestExecution.testExecution;
        return textResult(`Test execution created: **${te.jira.key}** — ${te.jira.summary}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
