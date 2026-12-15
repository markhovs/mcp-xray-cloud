import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, jqlQuote, str, strOrNull, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { resolveIssueId, resolveTestIds, untilIndexed } from "../lookups.js";
import { addTestsOutput, issueListOutput, issueSummary, issueWithTestsOutput } from "./shared.js";

export function registerTestPlanTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_plans",
    {
      title: "List test plans",
      description: "List test plans in a project",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max results"),
      }),
      outputSchema: issueListOutput("testPlans"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, limit }, ctx) => {
      const data = await client.graphql<{
        getTestPlans: {
          total: number;
          results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }>;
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
        { signal: ctx.mcpReq.signal },
      );

      const testPlans = data.getTestPlans.results.map(issueSummary);
      const structured = { total: data.getTestPlans.total, testPlans };
      if (!testPlans.length) return toolResult("No test plans found.", structured);

      const lines = testPlans.map((p) => `- **${p.key}**: ${p.summary} (${p.status ?? ""})`);
      return toolResult(
        `Found ${data.getTestPlans.total} test plans (showing ${testPlans.length}):\n\n${lines.join("\n")}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_plan",
    {
      title: "Get test plan",
      description: "Get test plan details with associated tests (first 100)",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
      }),
      outputSchema: issueWithTestsOutput,
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_plan_key }, ctx) => {
      const plan = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTestPlans: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown>;
                tests: {
                  total: number;
                  results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }>;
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
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestPlans.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!plan) throw new XrayToolError(`Test plan ${test_plan_key} not found.`);

      const structured = {
        key: str(plan.jira.key),
        issueId: plan.issueId,
        summary: str(plan.jira.summary),
        status: strOrNull(plan.jira.status),
        assignee: strOrNull(plan.jira.assignee),
        description: strOrNull(plan.jira.description),
        totalTests: plan.tests.total,
        tests: plan.tests.results.map(issueSummary),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      if (structured.assignee) md += `- **Assignee**: ${structured.assignee}\n`;
      if (structured.description) md += `\n## Description\n${structured.description}\n`;

      md += `\n## Tests (${structured.totalTests})\n`;
      if (structured.tests.length) {
        for (const t of structured.tests) md += `- **${t.key}**: ${t.summary} (${t.status ?? ""})\n`;
      } else {
        md += "_No tests associated._\n";
      }
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test_plan",
    {
      title: "Create test plan",
      description: "Create a new test plan",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test plan title"),
        description: z.string().optional().describe("Description"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description }, ctx) => {
      const fields: Record<string, unknown> = {
        summary,
        project: { key: project_key },
      };
      if (description) fields.description = description;
      const jira = { fields };

      const data = await client.graphql<{
        createTestPlan: {
          testPlan: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation ($jira: JSON!) {
          createTestPlan(jira: $jira) {
            testPlan { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        { jira },
        { signal: ctx.mcpReq.signal },
      );

      const tp = data.createTestPlan.testPlan;
      const warnings = data.createTestPlan.warnings ?? [];
      return toolResult(withWarnings(`Test plan created: **${tp.jira.key}** — ${tp.jira.summary}`, warnings), {
        key: tp.jira.key,
        issueId: tp.issueId,
        summary: tp.jira.summary,
        warnings,
      });
    },
  );

  server.registerTool(
    "add_tests_to_test_plan",
    {
      title: "Add tests to test plan",
      description: "Add tests to an existing test plan",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
        test_keys: z.string().describe("Comma-separated test issue keys"),
      }),
      outputSchema: addTestsOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_plan_key, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const planId = await resolveIssueId(client, "testPlan", test_plan_key, { signal });

      const keys = test_keys
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
      const { issueIds, missing } = await resolveTestIds(client, keys, { signal });

      const data = await client.graphql<{
        addTestsToTestPlan: { addedTests: string[] | null; warning: string | null };
      }>(
        `mutation ($issueId: String!, $testIssueIds: [String!]!) {
          addTestsToTestPlan(issueId: $issueId, testIssueIds: $testIssueIds) {
            addedTests
            warning
          }
        }`,
        { issueId: planId, testIssueIds: issueIds },
        { signal },
      );

      const added = data.addTestsToTestPlan.addedTests ?? [];
      const warnings = [data.addTestsToTestPlan.warning].filter((w): w is string => !!w);
      let md = `Added ${added.length} test(s) to test plan **${test_plan_key}**.`;
      if (missing.length) md += `\n\nNot found: ${missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: test_plan_key,
        addedTestIssueIds: added,
        notFoundKeys: missing,
        warnings,
      });
    },
  );
}
