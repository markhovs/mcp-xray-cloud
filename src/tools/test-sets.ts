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

export function registerTestSetTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_sets",
    {
      title: "List test sets",
      description: "List test sets in a project and/or matching JQL, with paging",
      inputSchema: z.object({
        project_key: z.string().optional().describe("Jira project key"),
        jql: z.string().optional().describe("Extra JQL, ANDed with the project filter"),
        ...pagingInput,
      }),
      outputSchema: issueListOutput("testSets"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, jql, limit, start }, ctx) => {
      const { items, ...page } = await listIssues(client, "testSet", listJql(project_key, jql), limit, start, {
        signal: ctx.mcpReq.signal,
      });
      const structured = { ...page, testSets: items };
      if (!items.length) return toolResult("No test sets found.", structured);
      const lines = items.map((s) => `- **${s.key}**: ${s.summary} (${s.status ?? ""})`);
      return toolResult(
        `Found ${page.total} test sets (showing ${items.length}):\n\n${lines.join("\n")}${moreHint(page)}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_set",
    {
      title: "Get test set",
      description: "Get test set details with its tests (paged with tests_start)",
      inputSchema: z.object({
        test_set_key: z.string().describe("Test set issue key"),
        tests_start: z.number().int().min(0).default(0).describe("Offset into the set's tests (100 per page)"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        status: z.string().nullable(),
        description: z.string().nullable(),
        tests: z.array(issueSummarySchema),
        testsPage: z.object(pagingOutput),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_set_key, tests_start }, ctx) => {
      const set = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTestSets: {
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
            `query ($jql: String!, $start: Int) {
              getTestSets(jql: $jql, limit: 1) {
                results {
                  issueId
                  jira(fields: ["key", "summary", "description", "status"])
                  tests(limit: 100, start: $start) {
                    total
                    results { issueId jira(fields: ["key", "summary", "status"]) }
                  }
                }
              }
            }`,
            { jql: `key = ${jqlQuote(test_set_key)}`, start: tests_start },
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestSets.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!set) throw new XrayToolError(`Test set ${test_set_key} not found.`);

      const tests = set.tests.results.map(issueSummary);
      const testsPage = pageInfo(set.tests.total, tests_start, tests.length);
      const structured = {
        key: str(set.jira.key),
        issueId: set.issueId,
        summary: str(set.jira.summary),
        status: strOrNull(set.jira.status),
        description: strOrNull(set.jira.description),
        tests,
        testsPage,
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      if (structured.description) md += `\n## Description\n${structured.description}\n`;
      md += `\n## Tests (${testsPage.total})\n`;
      if (tests.length) {
        for (const t of tests) md += `- **${t.key}**: ${t.summary} (${t.status ?? ""})\n`;
      } else {
        md += "_No tests associated._\n";
      }
      if (testsPage.nextStart !== null) md += `\n_More tests: call again with tests_start=${testsPage.nextStart}._`;
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test_set",
    {
      title: "Create test set",
      description: "Create a test set, optionally with tests already in it",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test set title"),
        description: z.string().optional().describe("Description"),
        labels: listInput("Labels").optional(),
        test_keys: listInput("Tests to put in the set").optional(),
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
        createTestSet: {
          testSet: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation ($jira: JSON!, $testIssueIds: [String]) {
          createTestSet(jira: $jira, testIssueIds: $testIssueIds) {
            testSet { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        {
          jira: jiraFields(project_key, summary, description, labels),
          testIssueIds: tests.issueIds.length ? tests.issueIds : undefined,
        },
        { signal },
      );

      const ts = data.createTestSet.testSet;
      const warnings = data.createTestSet.warnings ?? [];
      let md = `Test set created: **${ts.jira.key}** — ${ts.jira.summary}`;
      if (tests.issueIds.length) md += ` (with ${tests.issueIds.length} test(s))`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: ts.jira.key,
        issueId: ts.issueId,
        summary: ts.jira.summary,
        includedTestIssueIds: tests.issueIds,
        notFoundKeys: tests.missing,
        warnings,
      });
    },
  );

  server.registerTool(
    "add_tests_to_test_set",
    {
      title: "Add tests to test set",
      description: "Associate one or more existing tests with a test set",
      inputSchema: z.object({
        test_set_key: z.string().describe("Test set issue key, e.g. CLCWP-1541"),
        test_keys: listInput('Test issue keys to add to the set, e.g. ["CLCWP-3103"]'),
      }),
      outputSchema: addMembersOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_set_key, test_keys }, ctx) => {
      const result = await addMembers(
        client,
        { kind: "testSet", key: test_set_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          addTestsToTestSet(issueId: $issueId, testIssueIds: $ids) { added: addedTests warning }
        }`,
        "addTestsToTestSet",
        { signal: ctx.mcpReq.signal },
      );
      const md = membershipMarkdown(
        "Added",
        result.addedIssueIds.length,
        "test",
        "to",
        `test set ${test_set_key}`,
        result.notFoundKeys,
      );
      return toolResult(withWarnings(md, result.warnings), result);
    },
  );

  server.registerTool(
    "remove_tests_from_test_set",
    {
      title: "Remove tests from test set",
      description: "Remove tests from a test set (the tests themselves are not changed)",
      inputSchema: z.object({
        test_set_key: z.string().describe("Test set issue key"),
        test_keys: listInput("Test issue keys to remove from the set"),
      }),
      outputSchema: removeMembersOutput,
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_set_key, test_keys }, ctx) => {
      const result = await removeMembers(
        client,
        { kind: "testSet", key: test_set_key },
        { kind: "test", keys: test_keys },
        `mutation ($issueId: String!, $ids: [String]!) { removeTestsFromTestSet(issueId: $issueId, testIssueIds: $ids) }`,
        { signal: ctx.mcpReq.signal },
      );
      return toolResult(
        membershipMarkdown(
          "Removed",
          result.removedKeys.length,
          "test",
          "from",
          `test set ${test_set_key}`,
          result.notFoundKeys,
        ),
        result,
      );
    },
  );
}
