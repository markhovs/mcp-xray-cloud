import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult, ANNOTATIONS, jqlQuote, jqlKeyIn } from "../helpers.js";

export function registerTestSetTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_test_sets",
    {
      title: "List test sets",
      description: "List test sets in a project",
      inputSchema: {
        project_key: z.string().describe("Jira project key"),
        limit: z.number().min(1).max(100).default(50).describe("Max results"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, limit }) => {
      try {
        const data = await client.graphql<{
          getTestSets: {
            total: number;
            results: Array<{
              issueId: string;
              jira: { key: string; summary: string; status: string };
            }>;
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
        );

        const sets = data.getTestSets.results;
        if (!sets.length) return textResult("No test sets found.");

        const lines = sets.map(
          (s) => `- **${s.jira.key}**: ${s.jira.summary} (${s.jira.status})`,
        );
        return textResult(
          `Found ${data.getTestSets.total} test sets (showing ${sets.length}):\n\n${lines.join("\n")}`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_test_set",
    {
      title: "Get test set",
      description: "Get test set details with associated tests",
      inputSchema: {
        test_set_key: z.string().describe("Test set issue key"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_set_key }) => {
      try {
        const data = await client.graphql<{
          getTestSets: {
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
            getTestSets(jql: $jql, limit: 1) {
              results {
                issueId
                jira(fields: ["key", "summary", "description", "status"])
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
        );

        const set = data.getTestSets.results[0];
        if (!set) return errorResult(`Test set ${test_set_key} not found.`);

        let md = `# ${str(set.jira.key)}: ${str(set.jira.summary)}\n\n`;
        md += `- **Status**: ${str(set.jira.status)}\n`;

        md += `\n## Tests (${set.tests.total})\n`;
        if (set.tests.results.length) {
          set.tests.results.forEach((t) => {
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
    "add_tests_to_test_set",
    {
      title: "Add tests to test set",
      description: "Associate one or more existing tests with a test set",
      inputSchema: {
        test_set_key: z.string().describe("Test set issue key, e.g. CLCWP-1541"),
        test_keys: z
          .array(z.string())
          .min(1)
          .describe("Test issue keys to add to the set, e.g. [\"CLCWP-3103\"]"),
      },
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_set_key, test_keys }) => {
      try {
        const setLookup = await client.graphql<{
          getTestSets: { results: Array<{ issueId: string }> };
        }>(
          `query ($jql: String!) { getTestSets(jql: $jql, limit: 1) { results { issueId } } }`,
          { jql: `key = ${jqlQuote(test_set_key)}` },
        );
        const setIssueId = setLookup.getTestSets.results[0]?.issueId;
        if (!setIssueId) return errorResult(`Test set ${test_set_key} not found.`);

        const jql = jqlKeyIn(test_keys);
        const testsLookup = await client.graphql<{
          getTests: { results: Array<{ issueId: string; jira: { key: string } }> };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTests(jql: $jql, limit: $limit) { results { issueId jira(fields: ["key"]) } }
          }`,
          { jql, limit: test_keys.length },
        );
        const testIssueIds = testsLookup.getTests.results.map((t) => t.issueId);
        if (!testIssueIds.length) return errorResult(`None of the tests were found: ${test_keys.join(", ")}`);

        const data = await client.graphql<{
          addTestsToTestSet: { addedTests: string[]; warning: string };
        }>(
          `mutation ($issueId: String!, $testIssueIds: [String]!) {
            addTestsToTestSet(issueId: $issueId, testIssueIds: $testIssueIds) {
              addedTests
              warning
            }
          }`,
          { issueId: setIssueId, testIssueIds },
        );

        const added = data.addTestsToTestSet.addedTests?.length ?? 0;
        let md = `Added ${added} test(s) to test set **${test_set_key}**.`;
        if (data.addTestsToTestSet.warning) md += `\n\nWarning: ${data.addTestsToTestSet.warning}`;
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
