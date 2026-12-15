import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import {
  ANNOTATIONS,
  jqlQuote,
  listInput,
  moreHint,
  pageInfo,
  pagingInput,
  pagingOutput,
  str,
  strOrNull,
  toList,
  toolResult,
  withWarnings,
  XrayToolError,
} from "../helpers.js";
import { resolveIssueIds, untilIndexed } from "../lookups.js";
import {
  addMembers,
  addMembersOutput,
  issueListOutput,
  issueSummary,
  issueSummarySchema,
  jiraFields,
  listIssues,
  listJql,
  membershipMarkdown,
  removeMembers,
  removeMembersOutput,
} from "./shared.js";

type IssueRow = { issueId: string; jira: { key: string; summary: string; status: unknown } };

export function registerTestPlanTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_plans",
    {
      title: "List test plans",
      description: "List test plans in a project and/or matching JQL, with paging",
      inputSchema: z.object({
        project_key: z.string().optional().describe("Jira project key"),
        jql: z.string().optional().describe("Extra JQL, ANDed with the project filter"),
        ...pagingInput,
      }),
      outputSchema: issueListOutput("testPlans"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, jql, limit, start }, ctx) => {
      const { items, ...page } = await listIssues(client, "testPlan", listJql(project_key, jql), limit, start, {
        signal: ctx.mcpReq.signal,
      });
      const structured = { ...page, testPlans: items };
      if (!items.length) return toolResult("No test plans found.", structured);
      const lines = items.map((p) => `- **${p.key}**: ${p.summary} (${p.status ?? ""})`);
      return toolResult(
        `Found ${page.total} test plans (showing ${items.length}):\n\n${lines.join("\n")}${moreHint(page)}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_plan",
    {
      title: "Get test plan",
      description:
        "Get test plan details with its tests and test executions (each paged, 100 per page, via tests_start / executions_start)",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
        tests_start: z.number().int().min(0).default(0).describe("Offset into the plan's tests"),
        executions_start: z.number().int().min(0).default(0).describe("Offset into the plan's executions"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        status: z.string().nullable(),
        assignee: z.string().nullable(),
        description: z.string().nullable(),
        tests: z.array(issueSummarySchema),
        testsPage: z.object(pagingOutput),
        testExecutions: z.array(issueSummarySchema),
        testExecutionsPage: z.object(pagingOutput),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_plan_key, tests_start, executions_start }, ctx) => {
      const plan = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTestPlans: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown>;
                tests: { total: number; results: IssueRow[] };
                testExecutions: { total: number; results: IssueRow[] };
              }>;
            };
          }>(
            `query ($jql: String!, $testsStart: Int, $execStart: Int) {
              getTestPlans(jql: $jql, limit: 1) {
                results {
                  issueId
                  jira(fields: ["key", "summary", "description", "status", "assignee", "created", "updated"])
                  tests(limit: 100, start: $testsStart) {
                    total
                    results { issueId jira(fields: ["key", "summary", "status"]) }
                  }
                  testExecutions(limit: 100, start: $execStart) {
                    total
                    results { issueId jira(fields: ["key", "summary", "status"]) }
                  }
                }
              }
            }`,
            { jql: `key = ${jqlQuote(test_plan_key)}`, testsStart: tests_start, execStart: executions_start },
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestPlans.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!plan) throw new XrayToolError(`Test plan ${test_plan_key} not found.`);

      const tests = plan.tests.results.map(issueSummary);
      const testExecutions = plan.testExecutions.results.map(issueSummary);
      const structured = {
        key: str(plan.jira.key),
        issueId: plan.issueId,
        summary: str(plan.jira.summary),
        status: strOrNull(plan.jira.status),
        assignee: strOrNull(plan.jira.assignee),
        description: strOrNull(plan.jira.description),
        tests,
        testsPage: pageInfo(plan.tests.total, tests_start, tests.length),
        testExecutions,
        testExecutionsPage: pageInfo(plan.testExecutions.total, executions_start, testExecutions.length),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      if (structured.assignee) md += `- **Assignee**: ${structured.assignee}\n`;
      if (structured.description) md += `\n## Description\n${structured.description}\n`;
      md += `\n## Tests (${structured.testsPage.total})\n`;
      md += tests.length
        ? tests.map((t) => `- **${t.key}**: ${t.summary} (${t.status ?? ""})`).join("\n")
        : "_No tests associated._";
      md += `\n\n## Test Executions (${structured.testExecutionsPage.total})\n`;
      md += testExecutions.length
        ? testExecutions.map((e) => `- **${e.key}**: ${e.summary} (${e.status ?? ""})`).join("\n")
        : "_No executions linked._";
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test_plan",
    {
      title: "Create test plan",
      description: "Create a test plan, optionally with tests already in it",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test plan title"),
        description: z.string().optional().describe("Description"),
        labels: listInput("Labels").optional(),
        test_keys: listInput("Tests to put in the plan").optional(),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        includedTestIssueIds: z.array(z.string()),
        notFoundKeys: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description, labels, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const keys = toList(test_keys);
      const tests = keys.length
        ? await resolveIssueIds(client, "test", keys, { signal })
        : { issueIds: [], missing: [] };

      const data = await client.graphql<{
        createTestPlan: {
          testPlan: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation ($jira: JSON!, $testIssueIds: [String]) {
          createTestPlan(jira: $jira, testIssueIds: $testIssueIds) {
            testPlan { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        {
          jira: jiraFields(project_key, summary, description, labels),
          testIssueIds: tests.issueIds.length ? tests.issueIds : undefined,
        },
        { signal },
      );

      const tp = data.createTestPlan.testPlan;
      const warnings = data.createTestPlan.warnings ?? [];
      let md = `Test plan created: **${tp.jira.key}** — ${tp.jira.summary}`;
      if (tests.issueIds.length) md += ` (with ${tests.issueIds.length} test(s))`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: tp.jira.key,
        issueId: tp.issueId,
        summary: tp.jira.summary,
        includedTestIssueIds: tests.issueIds,
        notFoundKeys: tests.missing,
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
        test_keys: listInput("Test issue keys to add"),
      }),
      outputSchema: addMembersOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_plan_key, test_keys }, ctx) => {
      const result = await addMembers(
        client,
        { kind: "testPlan", key: test_plan_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String!]!) {
          addTestsToTestPlan(issueId: $issueId, testIssueIds: $ids) { added: addedTests warning }
        }`,
        "addTestsToTestPlan",
        { signal: ctx.mcpReq.signal },
      );
      const md = membershipMarkdown(
        "Added",
        result.addedIssueIds.length,
        "test",
        "to",
        `test plan ${test_plan_key}`,
        result.notFoundKeys,
      );
      return toolResult(withWarnings(md, result.warnings), result);
    },
  );

  server.registerTool(
    "remove_tests_from_test_plan",
    {
      title: "Remove tests from test plan",
      description: "Remove tests from a test plan (the tests themselves are not changed)",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
        test_keys: listInput("Test issue keys to remove from the plan"),
      }),
      outputSchema: removeMembersOutput,
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_plan_key, test_keys }, ctx) => {
      const result = await removeMembers(
        client,
        { kind: "testPlan", key: test_plan_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String]!) { removeTestsFromTestPlan(issueId: $issueId, testIssueIds: $ids) }`,
        { signal: ctx.mcpReq.signal },
      );
      return toolResult(
        membershipMarkdown(
          "Removed",
          result.removedKeys.length,
          "test",
          "from",
          `test plan ${test_plan_key}`,
          result.notFoundKeys,
        ),
        result,
      );
    },
  );

  server.registerTool(
    "add_test_executions_to_test_plan",
    {
      title: "Add test executions to test plan",
      description: "Link existing test executions to a test plan, so their results count towards the plan",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
        test_execution_keys: listInput("Test execution issue keys to link"),
      }),
      outputSchema: addMembersOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_plan_key, test_execution_keys }, ctx) => {
      const result = await addMembers(
        client,
        { kind: "testPlan", key: test_plan_key },
        { kind: "testExecution", keys: test_execution_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          addTestExecutionsToTestPlan(issueId: $issueId, testExecIssueIds: $ids) { added: addedTestExecutions warning }
        }`,
        "addTestExecutionsToTestPlan",
        { signal: ctx.mcpReq.signal },
      );
      const md = membershipMarkdown(
        "Added",
        result.addedIssueIds.length,
        "test execution",
        "to",
        `test plan ${test_plan_key}`,
        result.notFoundKeys,
      );
      return toolResult(withWarnings(md, result.warnings), result);
    },
  );

  server.registerTool(
    "remove_test_executions_from_test_plan",
    {
      title: "Remove test executions from test plan",
      description: "Unlink test executions from a test plan (the executions themselves are not changed)",
      inputSchema: z.object({
        test_plan_key: z.string().describe("Test plan issue key"),
        test_execution_keys: listInput("Test execution issue keys to unlink"),
      }),
      outputSchema: removeMembersOutput,
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_plan_key, test_execution_keys }, ctx) => {
      const result = await removeMembers(
        client,
        { kind: "testPlan", key: test_plan_key },
        { kind: "testExecution", keys: test_execution_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          removeTestExecutionsFromTestPlan(issueId: $issueId, testExecIssueIds: $ids)
        }`,
        { signal: ctx.mcpReq.signal },
      );
      return toolResult(
        membershipMarkdown(
          "Removed",
          result.removedKeys.length,
          "test execution",
          "from",
          `test plan ${test_plan_key}`,
          result.notFoundKeys,
        ),
        result,
      );
    },
  );
}
