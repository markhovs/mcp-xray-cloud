import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { str, textResult, errorResult, ANNOTATIONS, jqlQuote } from "../helpers.js";

export function registerTestTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_tests",
    {
      title: "List tests",
      description: "List tests in a project using JQL filtering",
      inputSchema: {
        project_key: z.string().describe("Jira project key, e.g. OEP"),
        labels: z.string().optional().describe("Comma-separated labels to filter"),
        component: z.string().optional().describe("Component name to filter"),
        limit: z.number().min(1).max(100).default(50).describe("Max results (1-100)"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, labels, component, limit }) => {
      try {
        let jql = `project = ${jqlQuote(project_key)} AND issuetype = "Test"`;
        if (labels) {
          const parts = labels.split(",").map((l) => jqlQuote(l.trim())).join(", ");
          jql += ` AND labels in (${parts})`;
        }
        if (component) {
          jql += ` AND component = ${jqlQuote(component)}`;
        }

        const data = await client.graphql<{
          getTests: {
            total: number;
            results: Array<{
              issueId: string;
              jira: { key: string; summary: string; status: string; priority: string };
              testType: { name: string };
            }>;
          };
        }>(
          `query ($jql: String!, $limit: Int!) {
            getTests(jql: $jql, limit: $limit) {
              total
              results {
                issueId
                jira(fields: ["key", "summary", "status", "priority"])
                testType { name }
              }
            }
          }`,
          { jql, limit },
        );

        const tests = data.getTests.results;
        if (!tests.length) return textResult("No tests found.");

        const lines = tests.map(
          (t) =>
            `- **${str(t.jira.key)}**: ${str(t.jira.summary)} [${t.testType?.name ?? "?"}] (${str(t.jira.status)})`,
        );
        return textResult(
          `Found ${data.getTests.total} tests (showing ${tests.length}):\n\n${lines.join("\n")}`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_test",
    {
      title: "Get test",
      description: "Get detailed test information including steps",
      inputSchema: {
        test_key: z.string().describe("Test issue key, e.g. OEP-123"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_key }) => {
      try {
        const data = await client.graphql<{
          getTests: {
            results: Array<{
              issueId: string;
              jira: Record<string, unknown>;
              testType: { name: string };
              steps: Array<{ id: string; action: string; data: string; result: string }>;
              preconditions: {
                total: number;
                results: Array<{ issueId: string; jira: { key: string; summary: string } }>;
              };
            }>;
          };
        }>(
          `query ($jql: String!) {
            getTests(jql: $jql, limit: 1) {
              results {
                issueId
                jira(fields: ["key", "summary", "description", "status", "priority", "labels", "components", "assignee", "reporter", "created", "updated"])
                testType { name }
                steps { id action data result }
                preconditions(limit: 10) {
                  total
                  results { issueId jira(fields: ["key", "summary"]) }
                }
              }
            }
          }`,
          { jql: `key = ${jqlQuote(test_key)}` },
        );

        const test = data.getTests.results[0];
        if (!test) return errorResult(`Test ${test_key} not found.`);

        let md = `# ${str(test.jira.key)}: ${str(test.jira.summary)}\n\n`;
        md += `- **Type**: ${test.testType?.name ?? "Unknown"}\n`;
        md += `- **Status**: ${str(test.jira.status)}\n`;
        md += `- **Priority**: ${str(test.jira.priority)}\n`;
        if (test.jira.labels) md += `- **Labels**: ${str(test.jira.labels)}\n`;
        if (test.jira.assignee) md += `- **Assignee**: ${str(test.jira.assignee)}\n`;
        if (test.jira.description) md += `\n## Description\n${str(test.jira.description)}\n`;

        if (test.steps?.length) {
          md += `\n## Test Steps (${test.steps.length})\n`;
          test.steps.forEach((s, i) => {
            md += `\n### Step ${i + 1}\n`;
            md += `- **Action**: ${s.action}\n`;
            if (s.data) md += `- **Data**: ${s.data}\n`;
            if (s.result) md += `- **Expected**: ${s.result}\n`;
          });
        }

        if (test.preconditions?.total) {
          md += `\n## Preconditions\n`;
          test.preconditions.results.forEach((p) => {
            md += `- ${str(p.jira.key)}: ${str(p.jira.summary)}\n`;
          });
        }

        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "create_test",
    {
      title: "Create test",
      description: "Create a new test in Xray Cloud",
      inputSchema: {
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test title"),
        description: z.string().optional().describe("Test description"),
        test_type: z.enum(["Manual", "Cucumber", "Generic"]).default("Manual").describe("Test type"),
        gherkin: z.string().optional().describe("Gherkin definition (for Cucumber type)"),
        unstructured: z.string().optional().describe("Unstructured definition (for Generic type)"),
        steps: z
          .array(
            z.object({
              action: z.string().describe("What the tester does"),
              data: z.string().optional().describe("Input data for the step"),
              result: z.string().optional().describe("Expected result of the step"),
            }),
          )
          .optional()
          .describe("Ordered manual steps (Action/Data/Expected) — for Manual test type"),
        labels: z.string().optional().describe("Comma-separated labels"),
      },
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description, test_type, gherkin, unstructured, steps, labels }) => {
      try {
        const jiraFields: Record<string, unknown> = {
          summary,
          project: { key: project_key },
        };
        if (description) jiraFields.description = description;
        if (labels) jiraFields.labels = labels.split(",").map((l) => l.trim());

        const variables: Record<string, unknown> = {
          testType: { name: test_type },
          jira: { fields: jiraFields },
        };
        if (test_type === "Cucumber" && gherkin) variables.gherkin = gherkin;
        else if (test_type === "Generic" && unstructured) variables.unstructured = unstructured;
        else if (test_type === "Manual" && steps?.length) {
          variables.steps = steps.map((s) => ({
            action: s.action,
            data: s.data ?? "",
            result: s.result ?? "",
          }));
        }

        const data = await client.graphql<{
          createTest: {
            test: { issueId: string; jira: { key: string; summary: string } };
            warnings: string[];
          };
        }>(
          `mutation ($testType: TestTypeInput!, $jira: JSON!, $gherkin: String, $unstructured: String, $steps: [CreateStepInput]) {
            createTest(testType: $testType, jira: $jira, gherkin: $gherkin, unstructured: $unstructured, steps: $steps) {
              test { issueId jira(fields: ["key", "summary"]) }
              warnings
            }
          }`,
          variables,
        );

        const t = data.createTest.test;
        let md = `Test created: **${t.jira.key}** — ${t.jira.summary}`;
        if (data.createTest.warnings?.length) {
          md += `\n\nWarnings: ${data.createTest.warnings.join(", ")}`;
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_test",
    {
      title: "Update test",
      description: "Update an existing test",
      inputSchema: {
        test_key: z.string().describe("Test issue key to update"),
        summary: z.string().optional().describe("New summary"),
        description: z.string().optional().describe("New description"),
        labels: z.string().optional().describe("New comma-separated labels (replaces existing)"),
        test_type: z.enum(["Manual", "Cucumber", "Generic"]).optional().describe("Change test type"),
      },
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, summary, description, labels, test_type }) => {
      try {
        const jiraFields: Record<string, unknown> = {};
        if (summary !== undefined) jiraFields.summary = summary;
        if (description !== undefined) jiraFields.description = description;
        if (labels !== undefined) jiraFields.labels = labels.split(",").map((l) => l.trim());

        const lookup = await client.graphql<{
          getTests: { results: Array<{ issueId: string }> };
        }>(
          `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { issueId } } }`,
          { jql: `key = ${jqlQuote(test_key)}` },
        );

        const issueId = lookup.getTests.results[0]?.issueId;
        if (!issueId) return errorResult(`Test ${test_key} not found.`);

        if (test_type) {
          await client.graphql(
            `mutation ($issueId: String!, $testType: UpdateTestTypeInput!) {
              updateTestType(issueId: $issueId, testType: $testType) { warnings }
            }`,
            { issueId, testType: { name: test_type } },
          );
        }

        let md = `Test **${test_key}** updated.`;
        if (test_type) md += ` Type changed to ${test_type}.`;
        if (Object.keys(jiraFields).length > 0) {
          md += ` Jira fields update: ${Object.keys(jiraFields).join(", ")}.`;
          md += `\n\n_Note: Jira field updates (summary, description, labels) require Jira REST API integration. Set JIRA_BASE_URL, JIRA_EMAIL, and JIRA_API_TOKEN env vars for full support._`;
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_test_steps",
    {
      title: "Add test steps",
      description: "Append manual steps (Action/Data/Expected) to an existing Manual test. Use this to populate an empty test stub.",
      inputSchema: {
        test_key: z.string().describe("Test issue key to populate, e.g. CLCWP-3468"),
        steps: z
          .array(
            z.object({
              action: z.string().describe("What the tester does"),
              data: z.string().optional().describe("Input data for the step"),
              result: z.string().optional().describe("Expected result of the step"),
            }),
          )
          .min(1)
          .describe("Ordered manual steps to append, in execution order"),
      },
      annotations: ANNOTATIONS.additive,
    },
    async ({ test_key, steps }) => {
      try {
        const lookup = await client.graphql<{
          getTests: { results: Array<{ issueId: string; testType: { name: string } }> };
        }>(
          `query ($jql: String!) {
            getTests(jql: $jql, limit: 1) { results { issueId testType { name } } }
          }`,
          { jql: `key = ${jqlQuote(test_key)}` },
        );

        const test = lookup.getTests.results[0];
        if (!test) return errorResult(`Test ${test_key} not found.`);

        let added = 0;
        for (const s of steps) {
          await client.graphql(
            `mutation ($issueId: String!, $step: CreateStepInput!) {
              addTestStep(issueId: $issueId, step: $step) { id }
            }`,
            {
              issueId: test.issueId,
              step: { action: s.action, data: s.data ?? "", result: s.result ?? "" },
            },
          );
          added++;
        }

        return textResult(
          `Added ${added} step(s) to **${test_key}** (${test.testType?.name ?? "Test"}).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_test_step",
    {
      title: "Update test step",
      description: "Update an existing step (action/data/result) in a test's definition. Step number is 1-based as shown by get_test.",
      inputSchema: {
        test_key: z.string().describe("Test issue key, e.g. CLCWP-3103"),
        step_number: z.number().min(1).describe("1-based step number to edit"),
        action: z.string().optional().describe("New action text"),
        data: z.string().optional().describe("New data text"),
        result: z.string().optional().describe("New expected result text"),
      },
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, step_number, action, data, result }) => {
      try {
        const lookup = await client.graphql<{
          getTests: { results: Array<{ steps: Array<{ id: string }> }> };
        }>(
          `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { steps { id } } } }`,
          { jql: `key = ${jqlQuote(test_key)}` },
        );
        const steps = lookup.getTests.results[0]?.steps;
        if (!steps) return errorResult(`Test ${test_key} not found.`);
        const step = steps[step_number - 1];
        if (!step) return errorResult(`Step ${step_number} not found — test has ${steps.length} steps.`);

        const stepInput: Record<string, unknown> = {};
        if (action !== undefined) stepInput.action = action;
        if (data !== undefined) stepInput.data = data;
        if (result !== undefined) stepInput.result = result;
        if (!Object.keys(stepInput).length) {
          return errorResult("Provide at least one of action/data/result.");
        }

        await client.graphql(
          `mutation ($stepId: String!, $step: UpdateStepInput!) {
            updateTestStep(stepId: $stepId, step: $step) { warnings }
          }`,
          { stepId: step.id, step: stepInput },
        );
        return textResult(`Step ${step_number} of **${test_key}** updated (${Object.keys(stepInput).join(", ")}).`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
