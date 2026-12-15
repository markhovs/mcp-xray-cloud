import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult, ANNOTATIONS, jqlQuote, jqlKeyIn } from "../helpers.js";

export function registerTestPlanTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_plans",
    {
      title: "List test plans",
      description: "List test plans in a project",
      inputSchema: {
        project_key: z.string().describe("Jira project key"),
        limit: z.number().min(1).max(100).default(50).describe("Max results"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, limit }) => {
      try {
        const data = await client.graphql<{
          getTestPlans: {
            total: number;
            results: Array<{
              issueId: string;
              jira: { key: string; summary: string; status: string };
            }>;
          };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTestPlans(jql: $jql, limit: $limit) {
              total
              results {
                issueId
                jira(fields: ["key", "summary", "status"])
              }
            }
          }`,
          { jql: `project = ${jqlQuote(project_key)}`, limit },
        );

        const plans = data.getTestPlans.results;
        if (!plans.length) return textResult("No test plans found.");

        const lines = plans.map(
          (p) => `- **${str(p.jira.key)}**: ${str(p.jira.summary)} (${str(p.jira.status)})`,
        );
        return textResult(
          `Found ${data.getTestPlans.total} test plans (showing ${plans.length}):\n\n${lines.join("\n")}`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_test_plan",
    {
      title: "Get test plan",
      description: "Get test plan details with associated tests",
      inputSchema: {
        test_plan_key: z.string().describe("Test plan issue key"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_plan_key }) => {
      try {
        const data = await client.graphql<{
          getTestPlans: {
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
            getTestPlans(jql: $jql, limit: 1) {
              results {
                issueId
                jira(fields: ["key", "summary", "description", "status", "assignee", "created", "updated"])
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
          { jql: `key = ${jqlQuote(test_plan_key)}` },
        );

        const plan = data.getTestPlans.results[0];
        if (!plan) return errorResult(`Test plan ${test_plan_key} not found.`);

        let md = `# ${str(plan.jira.key)}: ${str(plan.jira.summary)}\n\n`;
        md += `- **Status**: ${str(plan.jira.status)}\n`;
        if (plan.jira.assignee) md += `- **Assignee**: ${str(plan.jira.assignee)}\n`;
        if (plan.jira.description) md += `\n## Description\n${str(plan.jira.description)}\n`;

        md += `\n## Tests (${plan.tests.total})\n`;
        if (plan.tests.results.length) {
          plan.tests.results.forEach((t) => {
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

  server.registerTool(
    "create_test_plan",
    {
      title: "Create test plan",
      description: "Create a new test plan",
      inputSchema: {
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test plan title"),
        description: z.string().optional().describe("Description"),
      },
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description }) => {
      try {
        const jira: Record<string, unknown> = {
          summary,
          project: { key: project_key },
        };
        if (description) jira.description = description;

        const data = await client.graphql<{
          createTestPlan: {
            testPlan: { issueId: string; jira: { key: string; summary: string } };
            warnings: string[];
          };
        }>(
          `mutation ($jira: JSON!) {
            createTestPlan(jira: $jira) {
              testPlan { issueId jira(fields: ["key", "summary"]) }
              warnings
            }
          }`,
          { jira },
        );

        const tp = data.createTestPlan.testPlan;
        return textResult(`Test plan created: **${tp.jira.key}** — ${tp.jira.summary}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_tests_to_test_plan",
    {
      title: "Add tests to test plan",
      description: "Add tests to an existing test plan",
      inputSchema: {
        test_plan_key: z.string().describe("Test plan issue key"),
        test_keys: z.string().describe("Comma-separated test issue keys"),
      },
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_plan_key, test_keys }) => {
      try {
        const lookup = await client.graphql<{
          getTestPlans: { results: Array<{ issueId: string }> };
        }>(
          `query ($jql: String!) { getTestPlans(jql: $jql, limit: 1) { results { issueId } } }`,
          { jql: `key = ${jqlQuote(test_plan_key)}` },
        );
        const planId = lookup.getTestPlans.results[0]?.issueId;
        if (!planId) return errorResult(`Test plan ${test_plan_key} not found.`);

        const keys = test_keys.split(",").map((k) => k.trim());
        const jql = jqlKeyIn(keys);
        const testsLookup = await client.graphql<{
          getTests: { results: Array<{ issueId: string; jira: { key: string } }> };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTests(jql: $jql, limit: $limit) { results { issueId jira(fields: ["key"]) } }
          }`,
          { jql, limit: keys.length },
        );

        const testIds = testsLookup.getTests.results.map((t) => t.issueId);
        if (!testIds.length) return errorResult("No matching tests found.");

        await client.graphql(
          `mutation ($issueId: String!, $testIssueIds: [String!]!) {
            addTestsToTestPlan(issueId: $issueId, testIssueIds: $testIssueIds) {
              addedTests
              warning
            }
          }`,
          { issueId: planId, testIssueIds: testIds },
        );

        return textResult(`Added ${testIds.length} test(s) to test plan **${test_plan_key}**.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
