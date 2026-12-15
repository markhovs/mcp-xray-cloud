import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult, ANNOTATIONS, jqlQuote, jqlKeyIn } from "../helpers.js";

export function registerTestExecutionTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_executions",
    {
      title: "List test executions",
      description: "List test executions in a project",
      inputSchema: {
        project_key: z.string().describe("Jira project key"),
        limit: z.number().min(1).max(100).default(50).describe("Max results"),
      },
      annotations: ANNOTATIONS.readOnly,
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
          { jql: `project = ${jqlQuote(project_key)}`, limit },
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

  server.registerTool(
    "get_test_execution",
    {
      title: "Get test execution",
      description: "Get test execution details with test runs",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
      },
      annotations: ANNOTATIONS.readOnly,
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
          { jql: `key = ${jqlQuote(test_execution_key)}` },
        );

        const exec = data.getTestExecutions.results[0];
        if (!exec) return errorResult(`Test execution ${test_execution_key} not found.`);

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

  server.registerTool(
    "create_test_execution",
    {
      title: "Create test execution",
      description: "Create a new test execution",
      inputSchema: {
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Execution title"),
        description: z.string().optional().describe("Description"),
        test_plan_key: z.string().optional().describe("Associate with test plan"),
        test_environments: z.string().optional().describe("Comma-separated test environments, e.g. stage"),
        test_keys: z
          .array(z.string())
          .optional()
          .describe("Test issue keys to include in the execution, e.g. [\"CLCWP-3103\"]"),
      },
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description, test_plan_key, test_environments, test_keys }) => {
      try {
        const fields: Record<string, unknown> = {
          summary,
          project: { key: project_key },
        };
        if (description) fields.description = description;
        const jira = { fields };

        const variables: Record<string, unknown> = { jira };
        const argDefs = ["$jira: JSON!"];
        const argUses = ["jira: $jira"];

        if (test_plan_key) {
          const lookup = await client.graphql<{
            getTestPlans: { results: Array<{ issueId: string }> };
          }>(
            `query ($jql: String!) { getTestPlans(jql: $jql, limit: 1) { results { issueId } } }`,
            { jql: `key = ${jqlQuote(test_plan_key)}` },
          );
          if (lookup.getTestPlans.results[0]) {
            variables.testPlanId = lookup.getTestPlans.results[0].issueId;
            argDefs.push("$testPlanId: String");
            argUses.push("testPlanId: $testPlanId");
          }
        }

        if (test_keys?.length) {
          const jql = jqlKeyIn(test_keys);
          const lookup = await client.graphql<{
            getTests: { results: Array<{ issueId: string }> };
          }>(
            `query ($jql: String!, $limit: Int!) { getTests(jql: $jql, limit: $limit) { results { issueId } } }`,
            { jql, limit: test_keys.length },
          );
          const testIssueIds = lookup.getTests.results.map((t) => t.issueId);
          if (testIssueIds.length) {
            variables.testIssueIds = testIssueIds;
            argDefs.push("$testIssueIds: [String]");
            argUses.push("testIssueIds: $testIssueIds");
          }
        }

        if (test_environments) {
          variables.testEnvironments = test_environments.split(",").map((e) => e.trim());
          argDefs.push("$testEnvironments: [String]");
          argUses.push("testEnvironments: $testEnvironments");
        }

        const mutation = `mutation (${argDefs.join(", ")}) {
          createTestExecution(${argUses.join(", ")}) {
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
        const added = (variables.testIssueIds as string[] | undefined)?.length ?? 0;
        let md = `Test execution created: **${te.jira.key}** — ${te.jira.summary}`;
        if (added) md += ` (with ${added} test(s))`;
        if (data.createTestExecution.warnings?.length) {
          md += `\n\nWarnings: ${data.createTestExecution.warnings.join(", ")}`;
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_tests_to_test_execution",
    {
      title: "Add tests to test execution",
      description: "Add existing tests to an existing test execution (creates their test runs)",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key, e.g. CLCWP-3641"),
        test_keys: z.array(z.string()).min(1).describe("Test issue keys to add, e.g. [\"CLCWP-3103\"]"),
      },
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_execution_key, test_keys }) => {
      try {
        const execLookup = await client.graphql<{
          getTestExecutions: { results: Array<{ issueId: string }> };
        }>(
          `query ($jql: String!) { getTestExecutions(jql: $jql, limit: 1) { results { issueId } } }`,
          { jql: `key = ${jqlQuote(test_execution_key)}` },
        );
        const execIssueId = execLookup.getTestExecutions.results[0]?.issueId;
        if (!execIssueId) return errorResult(`Test execution ${test_execution_key} not found.`);

        const jql = jqlKeyIn(test_keys);
        const testsLookup = await client.graphql<{
          getTests: { results: Array<{ issueId: string }> };
        }>(
          `query ($jql: String!, $limit: Int!) { getTests(jql: $jql, limit: $limit) { results { issueId } } }`,
          { jql, limit: test_keys.length },
        );
        const testIssueIds = testsLookup.getTests.results.map((t) => t.issueId);
        if (!testIssueIds.length) return errorResult(`None of the tests were found: ${test_keys.join(", ")}`);

        const data = await client.graphql<{
          addTestsToTestExecution: { addedTests: string[]; warning: string };
        }>(
          `mutation ($issueId: String!, $testIssueIds: [String]!) {
            addTestsToTestExecution(issueId: $issueId, testIssueIds: $testIssueIds) {
              addedTests
              warning
            }
          }`,
          { issueId: execIssueId, testIssueIds },
        );

        const added = data.addTestsToTestExecution.addedTests?.length ?? 0;
        let md = `Added ${added} test(s) to execution **${test_execution_key}**.`;
        if (data.addTestsToTestExecution.warning) md += `\n\nWarning: ${data.addTestsToTestExecution.warning}`;
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
