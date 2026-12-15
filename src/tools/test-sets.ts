import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, jqlQuote, str, strOrNull, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { resolveIssueId, resolveTestIds, untilIndexed } from "../lookups.js";
import { addTestsOutput, issueListOutput, issueSummary, issueWithTestsOutput } from "./shared.js";

export function registerTestSetTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_sets",
    {
      title: "List test sets",
      description: "List test sets in a project",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max results"),
      }),
      outputSchema: issueListOutput("testSets"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, limit }, ctx) => {
      const data = await client.graphql<{
        getTestSets: {
          total: number;
          results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }>;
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
        { jql: `project = ${jqlQuote(project_key)}`, limit },
        { signal: ctx.mcpReq.signal },
      );

      const testSets = data.getTestSets.results.map(issueSummary);
      const structured = { total: data.getTestSets.total, testSets };
      if (!testSets.length) return toolResult("No test sets found.", structured);

      const lines = testSets.map((s) => `- **${s.key}**: ${s.summary} (${s.status ?? ""})`);
      return toolResult(
        `Found ${data.getTestSets.total} test sets (showing ${testSets.length}):\n\n${lines.join("\n")}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test_set",
    {
      title: "Get test set",
      description: "Get test set details with associated tests (first 100)",
      inputSchema: z.object({
        test_set_key: z.string().describe("Test set issue key"),
      }),
      outputSchema: issueWithTestsOutput,
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_set_key }, ctx) => {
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
            `query ($jql: String!) {
          getTestSets(jql: $jql, limit: 1) {
            results {
              issueId
              jira(fields: ["key", "summary", "description", "status", "assignee"])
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
            { jql: `key = ${jqlQuote(test_set_key)}` },
            { signal: ctx.mcpReq.signal },
          );
          return data.getTestSets.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!set) throw new XrayToolError(`Test set ${test_set_key} not found.`);

      const structured = {
        key: str(set.jira.key),
        issueId: set.issueId,
        summary: str(set.jira.summary),
        status: strOrNull(set.jira.status),
        assignee: strOrNull(set.jira.assignee),
        description: strOrNull(set.jira.description),
        totalTests: set.tests.total,
        tests: set.tests.results.map(issueSummary),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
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
    "add_tests_to_test_set",
    {
      title: "Add tests to test set",
      description: "Associate one or more existing tests with a test set",
      inputSchema: z.object({
        test_set_key: z.string().describe("Test set issue key, e.g. CLCWP-1541"),
        test_keys: z.array(z.string()).min(1).describe('Test issue keys to add to the set, e.g. ["CLCWP-3103"]'),
      }),
      outputSchema: addTestsOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_set_key, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const setIssueId = await resolveIssueId(client, "testSet", test_set_key, { signal });
      const { issueIds, missing } = await resolveTestIds(client, test_keys, { signal });

      const data = await client.graphql<{
        addTestsToTestSet: { addedTests: string[] | null; warning: string | null };
      }>(
        `mutation ($issueId: String!, $testIssueIds: [String]!) {
          addTestsToTestSet(issueId: $issueId, testIssueIds: $testIssueIds) {
            addedTests
            warning
          }
        }`,
        { issueId: setIssueId, testIssueIds: issueIds },
        { signal },
      );

      const added = data.addTestsToTestSet.addedTests ?? [];
      const warnings = [data.addTestsToTestSet.warning].filter((w): w is string => !!w);
      let md = `Added ${added.length} test(s) to test set **${test_set_key}**.`;
      if (missing.length) md += `\n\nNot found: ${missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: test_set_key,
        addedTestIssueIds: added,
        notFoundKeys: missing,
        warnings,
      });
    },
  );
}
