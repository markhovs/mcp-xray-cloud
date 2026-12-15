import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, jqlQuote, str, strOrNull, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { resolveIssueId, resolveTestIds, untilIndexed } from "../lookups.js";
import { addTestsOutput, issueListOutput, issueSummary } from "./shared.js";

export function registerTestExecutionTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_executions",
    {
      title: "List test executions",
      description: "List test executions in a project",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max results"),
      }),
      outputSchema: issueListOutput("testExecutions"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, limit }, ctx) => {
      const data = await client.graphql<{
        getTestExecutions: {
          total: number;
          results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }>;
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
        { signal: ctx.mcpReq.signal },
      );

      const testExecutions = data.getTestExecutions.results.map(issueSummary);
      const structured = { total: data.getTestExecutions.total, testExecutions };
      if (!testExecutions.length) return toolResult("No test executions found.", structured);

      const lines = testExecutions.map((e) => `- **${e.key}**: ${e.summary} (${e.status ?? ""})`);
      return toolResult(
        `Found ${data.getTestExecutions.total} test executions (showing ${testExecutions.length}):\n\n${lines.join("\n")}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_execution",
    {
      title: "Get test execution",
      description: "Get test execution details with test runs (first 100)",
      inputSchema: z.object({
        test_execution_key: z.string().describe("Test execution issue key"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        status: z.string().nullable(),
        assignee: z.string().nullable(),
        description: z.string().nullable(),
        totalRuns: z.number().describe("Total test runs (only the first 100 are listed)"),
        runs: z.array(
          z.object({
            runId: z.string(),
            testKey: z.string().nullable(),
            testSummary: z.string().nullable(),
            status: z.string().nullable(),
            comment: z.string().nullable(),
            defects: z.array(z.string()),
            executedById: z.string().nullable(),
            startedOn: z.string().nullable(),
            finishedOn: z.string().nullable(),
          }),
        ),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_execution_key }, ctx) => {
      const exec = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTestExecutions: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown>;
                testRuns: {
                  total: number;
                  results: Array<{
                    id: string;
                    status: { name: string } | null;
                    test: { jira: { key: string; summary: string } } | null;
                    comment: string | null;
                    defects: string[] | null;
                    executedById: string | null;
                    startedOn: string | null;
                    finishedOn: string | null;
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
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestExecutions.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!exec) throw new XrayToolError(`Test execution ${test_execution_key} not found.`);

      const structured = {
        key: str(exec.jira.key),
        issueId: exec.issueId,
        summary: str(exec.jira.summary),
        status: strOrNull(exec.jira.status),
        assignee: strOrNull(exec.jira.assignee),
        description: strOrNull(exec.jira.description),
        totalRuns: exec.testRuns.total,
        runs: exec.testRuns.results.map((r) => ({
          runId: r.id,
          testKey: r.test?.jira?.key ?? null,
          testSummary: r.test?.jira?.summary ?? null,
          status: r.status?.name ?? null,
          comment: r.comment || null,
          defects: r.defects ?? [],
          executedById: r.executedById ?? null,
          startedOn: r.startedOn ?? null,
          finishedOn: r.finishedOn ?? null,
        })),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      if (structured.assignee) md += `- **Assignee**: ${structured.assignee}\n`;

      md += `\n## Test Runs (${structured.totalRuns})\n`;
      if (structured.runs.length) {
        for (const r of structured.runs) {
          md += `- **${r.testKey ?? "?"}**: ${r.testSummary ?? "?"} — **${r.status ?? "?"}**`;
          if (r.comment) md += ` | ${r.comment}`;
          md += "\n";
        }
      } else {
        md += "_No test runs._\n";
      }
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test_execution",
    {
      title: "Create test execution",
      description: "Create a new test execution",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Execution title"),
        description: z.string().optional().describe("Description"),
        test_plan_key: z.string().optional().describe("Associate with test plan"),
        test_environments: z.string().optional().describe("Comma-separated test environments, e.g. stage"),
        test_keys: z
          .array(z.string())
          .optional()
          .describe('Test issue keys to include in the execution, e.g. ["CLCWP-3103"]'),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        testPlanIssueId: z.string().nullable(),
        includedTestIssueIds: z.array(z.string()),
        notFoundKeys: z.array(z.string()).describe("Requested test keys that do not exist"),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description, test_plan_key, test_environments, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const fields: Record<string, unknown> = {
        summary,
        project: { key: project_key },
      };
      if (description) fields.description = description;

      const variables: Record<string, unknown> = { jira: { fields } };
      const argDefs = ["$jira: JSON!"];
      const argUses = ["jira: $jira"];

      // Resolve everything first so a bad key fails before anything is created.
      const testPlanIssueId = test_plan_key
        ? await resolveIssueId(client, "testPlan", test_plan_key, { signal })
        : null;

      const tests = test_keys?.length
        ? await resolveTestIds(client, test_keys, { signal })
        : { issueIds: [], missing: [] };
      if (tests.issueIds.length) {
        variables.testIssueIds = tests.issueIds;
        argDefs.push("$testIssueIds: [String]");
        argUses.push("testIssueIds: $testIssueIds");
      }

      if (test_environments) {
        variables.testEnvironments = test_environments.split(",").map((e) => e.trim());
        argDefs.push("$testEnvironments: [String]");
        argUses.push("testEnvironments: $testEnvironments");
      }

      const data = await client.graphql<{
        createTestExecution: {
          testExecution: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation (${argDefs.join(", ")}) {
          createTestExecution(${argUses.join(", ")}) {
            testExecution { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        variables,
        { signal },
      );

      const te = data.createTestExecution.testExecution;
      const warnings = [...(data.createTestExecution.warnings ?? [])];

      // createTestExecution has no plan argument: link the new execution to the plan separately.
      if (testPlanIssueId) {
        const linked = await client.graphql<{
          addTestExecutionsToTestPlan: { addedTestExecutions: string[] | null; warning: string | null };
        }>(
          `mutation ($issueId: String!, $testExecIssueIds: [String]!) {
            addTestExecutionsToTestPlan(issueId: $issueId, testExecIssueIds: $testExecIssueIds) {
              addedTestExecutions
              warning
            }
          }`,
          { issueId: testPlanIssueId, testExecIssueIds: [te.issueId] },
          { signal },
        );
        if (linked.addTestExecutionsToTestPlan.warning) warnings.push(linked.addTestExecutionsToTestPlan.warning);
      }
      let md = `Test execution created: **${te.jira.key}** — ${te.jira.summary}`;
      if (tests.issueIds.length) md += ` (with ${tests.issueIds.length} test(s))`;
      if (test_plan_key) md += `, linked to test plan **${test_plan_key}**`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: te.jira.key,
        issueId: te.issueId,
        summary: te.jira.summary,
        testPlanIssueId,
        includedTestIssueIds: tests.issueIds,
        notFoundKeys: tests.missing,
        warnings,
      });
    },
  );

  server.registerTool(
    "add_tests_to_test_execution",
    {
      title: "Add tests to test execution",
      description: "Add existing tests to an existing test execution (creates their test runs)",
      inputSchema: z.object({
        test_execution_key: z.string().describe("Test execution issue key, e.g. CLCWP-3641"),
        test_keys: z.array(z.string()).min(1).describe('Test issue keys to add, e.g. ["CLCWP-3103"]'),
      }),
      outputSchema: addTestsOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_execution_key, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const execIssueId = await resolveIssueId(client, "testExecution", test_execution_key, { signal });
      const { issueIds, missing } = await resolveTestIds(client, test_keys, { signal });

      const data = await client.graphql<{
        addTestsToTestExecution: { addedTests: string[] | null; warning: string | null };
      }>(
        `mutation ($issueId: String!, $testIssueIds: [String]!) {
          addTestsToTestExecution(issueId: $issueId, testIssueIds: $testIssueIds) {
            addedTests
            warning
          }
        }`,
        { issueId: execIssueId, testIssueIds: issueIds },
        { signal },
      );

      const added = data.addTestsToTestExecution.addedTests ?? [];
      const warnings = [data.addTestsToTestExecution.warning].filter((w): w is string => !!w);
      let md = `Added ${added.length} test(s) to execution **${test_execution_key}**.`;
      if (missing.length) md += `\n\nNot found: ${missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: test_execution_key,
        addedTestIssueIds: added,
        notFoundKeys: missing,
        warnings,
      });
    },
  );
}
