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
import { resolveIssueId, resolveIssueIds, untilIndexed } from "../lookups.js";
import {
  addMembers,
  addMembersOutput,
  issueListOutput,
  jiraFields,
  listIssues,
  listJql,
  membershipMarkdown,
  removeMembers,
  removeMembersOutput,
} from "./shared.js";

export function registerTestExecutionTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_executions",
    {
      title: "List test executions",
      description: "List test executions in a project and/or matching JQL, with paging",
      inputSchema: z.object({
        project_key: z.string().optional().describe("Jira project key"),
        jql: z.string().optional().describe("Extra JQL, ANDed with the project filter"),
        ...pagingInput,
      }),
      outputSchema: issueListOutput("testExecutions"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, jql, limit, start }, ctx) => {
      const { items, ...page } = await listIssues(client, "testExecution", listJql(project_key, jql), limit, start, {
        signal: ctx.mcpReq.signal,
      });
      const structured = { ...page, testExecutions: items };
      if (!items.length) return toolResult("No test executions found.", structured);
      const lines = items.map((e) => `- **${e.key}**: ${e.summary} (${e.status ?? ""})`);
      return toolResult(
        `Found ${page.total} test executions (showing ${items.length}):\n\n${lines.join("\n")}${moreHint(page)}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_execution",
    {
      title: "Get test execution",
      description: "Get test execution details, environments and test runs (paged, 100 per page, via runs_start)",
      inputSchema: z.object({
        test_execution_key: z.string().describe("Test execution issue key"),
        runs_start: z.number().int().min(0).default(0).describe("Offset into the execution's runs"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        status: z.string().nullable(),
        assignee: z.string().nullable(),
        description: z.string().nullable(),
        testEnvironments: z.array(z.string()),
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
        runsPage: z.object(pagingOutput),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_execution_key, runs_start }, ctx) => {
      const exec = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTestExecutions: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown>;
                testEnvironments: string[] | null;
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
            `query ($jql: String!, $start: Int) {
              getTestExecutions(jql: $jql, limit: 1) {
                results {
                  issueId
                  jira(fields: ["key", "summary", "description", "status", "assignee", "created", "updated"])
                  testEnvironments
                  testRuns(limit: 100, start: $start) {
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
            { jql: `key = ${jqlQuote(test_execution_key)}`, start: runs_start },
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestExecutions.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!exec) throw new XrayToolError(`Test execution ${test_execution_key} not found.`);

      const runs = exec.testRuns.results.map((r) => ({
        runId: r.id,
        testKey: r.test?.jira?.key ?? null,
        testSummary: r.test?.jira?.summary ?? null,
        status: r.status?.name ?? null,
        comment: r.comment || null,
        defects: r.defects ?? [],
        executedById: r.executedById ?? null,
        startedOn: r.startedOn ?? null,
        finishedOn: r.finishedOn ?? null,
      }));
      const structured = {
        key: str(exec.jira.key),
        issueId: exec.issueId,
        summary: str(exec.jira.summary),
        status: strOrNull(exec.jira.status),
        assignee: strOrNull(exec.jira.assignee),
        description: strOrNull(exec.jira.description),
        testEnvironments: exec.testEnvironments ?? [],
        runs,
        runsPage: pageInfo(exec.testRuns.total, runs_start, runs.length),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      if (structured.assignee) md += `- **Assignee**: ${structured.assignee}\n`;
      if (structured.testEnvironments.length) md += `- **Environments**: ${structured.testEnvironments.join(", ")}\n`;
      md += `\n## Test Runs (${structured.runsPage.total})\n`;
      if (runs.length) {
        for (const r of runs) {
          md += `- **${r.testKey ?? "?"}**: ${r.testSummary ?? "?"} — **${r.status ?? "?"}**`;
          if (r.comment) md += ` | ${r.comment}`;
          md += "\n";
        }
      } else {
        md += "_No test runs._\n";
      }
      if (structured.runsPage.nextStart !== null) {
        md += `\n_More runs: call again with runs_start=${structured.runsPage.nextStart}._`;
      }
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test_execution",
    {
      title: "Create test execution",
      description: "Create a test execution, optionally with tests, environments, and linked to a test plan",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Execution title"),
        description: z.string().optional().describe("Description"),
        labels: listInput("Labels").optional(),
        test_plan_key: z.string().optional().describe("Link the new execution to this test plan"),
        test_environments: listInput("Test environments, e.g. CWP_STAGE").optional(),
        test_keys: listInput('Test issue keys to include, e.g. ["CLCWP-3103"]').optional(),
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
    async ({ project_key, summary, description, labels, test_plan_key, test_environments, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      // Resolve everything first so a bad key fails before anything is created.
      const testPlanIssueId = test_plan_key
        ? await resolveIssueId(client, "testPlan", test_plan_key, { signal })
        : null;
      const keys = toList(test_keys);
      const tests = keys.length
        ? await resolveIssueIds(client, "test", keys, { signal })
        : { issueIds: [], missing: [] };
      const environments = toList(test_environments);

      const data = await client.graphql<{
        createTestExecution: {
          testExecution: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation ($jira: JSON!, $testIssueIds: [String], $testEnvironments: [String]) {
          createTestExecution(jira: $jira, testIssueIds: $testIssueIds, testEnvironments: $testEnvironments) {
            testExecution { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        {
          jira: jiraFields(project_key, summary, description, labels),
          testIssueIds: tests.issueIds.length ? tests.issueIds : undefined,
          testEnvironments: environments.length ? environments : undefined,
        },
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
        test_keys: listInput('Test issue keys to add, e.g. ["CLCWP-3103"]'),
      }),
      outputSchema: addMembersOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_execution_key, test_keys }, ctx) => {
      const result = await addMembers(
        client,
        { kind: "testExecution", key: test_execution_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String]) {
          addTestsToTestExecution(issueId: $issueId, testIssueIds: $ids) { added: addedTests warning }
        }`,
        "addTestsToTestExecution",
        { signal: ctx.mcpReq.signal },
      );
      const md = membershipMarkdown(
        "Added",
        result.addedIssueIds.length,
        "test",
        "to",
        `execution ${test_execution_key}`,
        result.notFoundKeys,
      );
      return toolResult(withWarnings(md, result.warnings), result);
    },
  );

  server.registerTool(
    "remove_tests_from_test_execution",
    {
      title: "Remove tests from test execution",
      description: "Remove tests from a test execution. Their test runs — including any results entered — are deleted.",
      inputSchema: z.object({
        test_execution_key: z.string().describe("Test execution issue key"),
        test_keys: listInput("Test issue keys to remove"),
      }),
      outputSchema: removeMembersOutput,
      annotations: ANNOTATIONS.destructive,
    },
    async ({ test_execution_key, test_keys }, ctx) => {
      const result = await removeMembers(
        client,
        { kind: "testExecution", key: test_execution_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          removeTestsFromTestExecution(issueId: $issueId, testIssueIds: $ids)
        }`,
        { signal: ctx.mcpReq.signal },
      );
      return toolResult(
        membershipMarkdown(
          "Removed",
          result.removedKeys.length,
          "test",
          "from",
          `execution ${test_execution_key}`,
          result.notFoundKeys,
        ),
        result,
      );
    },
  );

  server.registerTool(
    "update_test_execution_environments",
    {
      title: "Update test execution environments",
      description:
        "Add and/or remove test environments (e.g. CWP_STAGE) on a test execution. Unknown environments are created.",
      inputSchema: z.object({
        test_execution_key: z.string().describe("Test execution issue key"),
        add: listInput("Environments to add").optional(),
        remove: listInput("Environments to remove").optional(),
      }),
      outputSchema: z.object({
        key: z.string(),
        added: z.array(z.string()),
        createdEnvironments: z.array(z.string()),
        removed: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, add, remove }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const toAdd = toList(add);
      const toRemove = toList(remove);
      if (!toAdd.length && !toRemove.length) throw new XrayToolError("Provide environments to add and/or remove.");
      const issueId = await resolveIssueId(client, "testExecution", test_execution_key, { signal });

      const result = {
        key: test_execution_key,
        added: [] as string[],
        createdEnvironments: [] as string[],
        removed: toRemove,
        warnings: [] as string[],
      };
      if (toRemove.length) {
        await client.graphql(
          `mutation ($issueId: String!, $envs: [String]!) {
            removeTestEnvironmentsFromTestExecution(issueId: $issueId, testEnvironments: $envs)
          }`,
          { issueId, envs: toRemove },
          { signal },
        );
      }
      if (toAdd.length) {
        const data = await client.graphql<{
          addTestEnvironmentsToTestExecution: {
            associatedTestEnvironments: string[] | null;
            createdTestEnvironments: string[] | null;
            warning: string | null;
          };
        }>(
          `mutation ($issueId: String!, $envs: [String]!) {
            addTestEnvironmentsToTestExecution(issueId: $issueId, testEnvironments: $envs) {
              associatedTestEnvironments
              createdTestEnvironments
              warning
            }
          }`,
          { issueId, envs: toAdd },
          { signal },
        );
        const r = data.addTestEnvironmentsToTestExecution;
        result.added = r.associatedTestEnvironments ?? [];
        result.createdEnvironments = r.createdTestEnvironments ?? [];
        if (r.warning) result.warnings.push(r.warning);
      }
      const parts = [
        result.added.length ? `added ${result.added.join(", ")}` : "",
        result.removed.length ? `removed ${result.removed.join(", ")}` : "",
      ].filter(Boolean);
      return toolResult(
        withWarnings(`Environments of **${test_execution_key}**: ${parts.join("; ") || "unchanged"}.`, result.warnings),
        result,
      );
    },
  );
}
