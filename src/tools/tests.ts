import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, jqlQuote, str, strList, strOrNull, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { resolveIssueId } from "../lookups.js";

const testTypeEnum = z.enum(["Manual", "Cucumber", "Generic"]);

const stepInput = z.object({
  action: z.string().describe("What the tester does"),
  data: z.string().optional().describe("Input data for the step"),
  result: z.string().optional().describe("Expected result of the step"),
});

export function registerTestTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_tests",
    {
      title: "List tests",
      description: "List tests in a project using JQL filtering",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key, e.g. OEP"),
        labels: z.string().optional().describe("Comma-separated labels to filter"),
        component: z.string().optional().describe("Component name to filter"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max results (1-100)"),
      }),
      outputSchema: z.object({
        total: z.number().describe("Total matching tests (may exceed the returned page)"),
        tests: z.array(
          z.object({
            key: z.string(),
            issueId: z.string(),
            summary: z.string(),
            status: z.string().nullable(),
            priority: z.string().nullable(),
            testType: z.string().nullable(),
          }),
        ),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, labels, component, limit }, ctx) => {
      let jql = `project = ${jqlQuote(project_key)} AND issuetype = "Test"`;
      if (labels) {
        const parts = labels
          .split(",")
          .map((l) => jqlQuote(l.trim()))
          .join(", ");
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
            jira: { key: string; summary: string; status: unknown; priority: unknown };
            testType: { name: string } | null;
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
        { signal: ctx.mcpReq.signal },
      );

      const tests = data.getTests.results.map((t) => ({
        key: str(t.jira.key),
        issueId: t.issueId,
        summary: str(t.jira.summary),
        status: strOrNull(t.jira.status),
        priority: strOrNull(t.jira.priority),
        testType: t.testType?.name ?? null,
      }));
      const structured = { total: data.getTests.total, tests };
      if (!tests.length) return toolResult("No tests found.", structured);

      const lines = tests.map((t) => `- **${t.key}**: ${t.summary} [${t.testType ?? "?"}] (${t.status ?? ""})`);
      return toolResult(
        `Found ${data.getTests.total} tests (showing ${tests.length}):\n\n${lines.join("\n")}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_test",
    {
      title: "Get test",
      description: "Get detailed test information including steps",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key, e.g. OEP-123"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        testType: z.string().nullable(),
        status: z.string().nullable(),
        priority: z.string().nullable(),
        labels: z.array(z.string()),
        components: z.array(z.string()),
        assignee: z.string().nullable(),
        reporter: z.string().nullable(),
        description: z.string().nullable(),
        created: z.string().nullable(),
        updated: z.string().nullable(),
        steps: z.array(
          z.object({
            number: z.number().describe("1-based step number"),
            id: z.string(),
            action: z.string(),
            data: z.string(),
            result: z.string(),
          }),
        ),
        preconditions: z.array(z.object({ key: z.string(), summary: z.string() })),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_key }, ctx) => {
      const data = await client.graphql<{
        getTests: {
          results: Array<{
            issueId: string;
            jira: Record<string, unknown>;
            testType: { name: string } | null;
            steps: Array<{ id: string; action: string; data: string; result: string }> | null;
            preconditions: {
              total: number;
              results: Array<{ issueId: string; jira: { key: string; summary: string } }>;
            } | null;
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
        { signal: ctx.mcpReq.signal },
      );

      const test = data.getTests.results[0];
      if (!test) throw new XrayToolError(`Test ${test_key} not found.`);

      const j = test.jira;
      const structured = {
        key: str(j.key),
        issueId: test.issueId,
        summary: str(j.summary),
        testType: test.testType?.name ?? null,
        status: strOrNull(j.status),
        priority: strOrNull(j.priority),
        labels: strList(j.labels),
        components: strList(j.components),
        assignee: strOrNull(j.assignee),
        reporter: strOrNull(j.reporter),
        description: strOrNull(j.description),
        created: strOrNull(j.created),
        updated: strOrNull(j.updated),
        steps: (test.steps ?? []).map((s, i) => ({
          number: i + 1,
          id: s.id,
          action: s.action ?? "",
          data: s.data ?? "",
          result: s.result ?? "",
        })),
        preconditions: (test.preconditions?.results ?? []).map((p) => ({
          key: str(p.jira.key),
          summary: str(p.jira.summary),
        })),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Type**: ${structured.testType ?? "Unknown"}\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      md += `- **Priority**: ${structured.priority ?? ""}\n`;
      if (structured.labels.length) md += `- **Labels**: ${structured.labels.join(", ")}\n`;
      if (structured.assignee) md += `- **Assignee**: ${structured.assignee}\n`;
      if (structured.description) md += `\n## Description\n${structured.description}\n`;

      if (structured.steps.length) {
        md += `\n## Test Steps (${structured.steps.length})\n`;
        for (const s of structured.steps) {
          md += `\n### Step ${s.number}\n`;
          md += `- **Action**: ${s.action}\n`;
          if (s.data) md += `- **Data**: ${s.data}\n`;
          if (s.result) md += `- **Expected**: ${s.result}\n`;
        }
      }

      if (structured.preconditions.length) {
        md += `\n## Preconditions\n`;
        for (const p of structured.preconditions) md += `- ${p.key}: ${p.summary}\n`;
      }

      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_test",
    {
      title: "Create test",
      description: "Create a new test in Xray Cloud",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Test title"),
        description: z.string().optional().describe("Test description"),
        test_type: testTypeEnum.default("Manual").describe("Test type"),
        gherkin: z.string().optional().describe("Gherkin definition (for Cucumber type)"),
        unstructured: z.string().optional().describe("Unstructured definition (for Generic type)"),
        steps: z
          .array(stepInput)
          .optional()
          .describe("Ordered manual steps (Action/Data/Expected) — for Manual test type"),
        labels: z.string().optional().describe("Comma-separated labels"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, summary, description, test_type, gherkin, unstructured, steps, labels }, ctx) => {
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
          warnings: string[] | null;
        };
      }>(
        `mutation ($testType: TestTypeInput!, $jira: JSON!, $gherkin: String, $unstructured: String, $steps: [CreateStepInput]) {
          createTest(testType: $testType, jira: $jira, gherkin: $gherkin, unstructured: $unstructured, steps: $steps) {
            test { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        variables,
        { signal: ctx.mcpReq.signal },
      );

      const t = data.createTest.test;
      const warnings = data.createTest.warnings ?? [];
      return toolResult(withWarnings(`Test created: **${t.jira.key}** — ${t.jira.summary}`, warnings), {
        key: t.jira.key,
        issueId: t.issueId,
        summary: t.jira.summary,
        warnings,
      });
    },
  );

  server.registerTool(
    "update_test",
    {
      title: "Update test",
      description:
        "Update an existing test's type. Jira field changes (summary, description, labels) are not applied by this server and are reported back as not applied.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key to update"),
        summary: z.string().optional().describe("New summary"),
        description: z.string().optional().describe("New description"),
        labels: z.string().optional().describe("New comma-separated labels (replaces existing)"),
        test_type: testTypeEnum.optional().describe("Change test type"),
      }),
      outputSchema: z.object({
        key: z.string(),
        testTypeChangedTo: z.string().nullable(),
        jiraFieldsNotApplied: z
          .array(z.string())
          .describe("Requested Jira fields this server cannot update (needs the Jira REST API)"),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, summary, description, labels, test_type }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const jiraFields = Object.entries({ summary, description, labels })
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);

      const issueId = await resolveIssueId(client, "test", test_key, { signal });

      if (test_type) {
        await client.graphql(
          `mutation ($issueId: String!, $testType: UpdateTestTypeInput!) {
            updateTestType(issueId: $issueId, testType: $testType) { warnings }
          }`,
          { issueId, testType: { name: test_type } },
          { signal },
        );
      }

      let md = `Test **${test_key}** updated.`;
      if (test_type) md += ` Type changed to ${test_type}.`;
      if (jiraFields.length) {
        md += ` Jira fields update: ${jiraFields.join(", ")}.`;
        md += `\n\n_Note: Jira field updates (summary, description, labels) require Jira REST API integration and were not applied._`;
      }
      return toolResult(md, {
        key: test_key,
        testTypeChangedTo: test_type ?? null,
        jiraFieldsNotApplied: jiraFields,
      });
    },
  );

  server.registerTool(
    "add_test_steps",
    {
      title: "Add test steps",
      description:
        "Append manual steps (Action/Data/Expected) to an existing Manual test. Use this to populate an empty test stub.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key to populate, e.g. CLCWP-3468"),
        steps: z.array(stepInput).min(1).describe("Ordered manual steps to append, in execution order"),
      }),
      outputSchema: z.object({
        key: z.string(),
        testType: z.string().nullable(),
        addedStepIds: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ test_key, steps }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const lookup = await client.graphql<{
        getTests: { results: Array<{ issueId: string; testType: { name: string } | null }> };
      }>(
        `query ($jql: String!) {
          getTests(jql: $jql, limit: 1) { results { issueId testType { name } } }
        }`,
        { jql: `key = ${jqlQuote(test_key)}` },
        { signal },
      );

      const test = lookup.getTests.results[0];
      if (!test) throw new XrayToolError(`Test ${test_key} not found.`);

      // Sequential on purpose: Xray appends in call order.
      const addedStepIds: string[] = [];
      for (const s of steps) {
        const res = await client.graphql<{ addTestStep: { id: string } }>(
          `mutation ($issueId: String!, $step: CreateStepInput!) {
            addTestStep(issueId: $issueId, step: $step) { id }
          }`,
          {
            issueId: test.issueId,
            step: { action: s.action, data: s.data ?? "", result: s.result ?? "" },
          },
          { signal },
        );
        addedStepIds.push(res?.addTestStep?.id ?? "");
      }

      const testType = test.testType?.name ?? null;
      return toolResult(`Added ${addedStepIds.length} step(s) to **${test_key}** (${testType ?? "Test"}).`, {
        key: test_key,
        testType,
        addedStepIds,
      });
    },
  );

  server.registerTool(
    "update_test_step",
    {
      title: "Update test step",
      description:
        "Update an existing step (action/data/result) in a test's definition. Step number is 1-based as shown by get_test.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key, e.g. CLCWP-3103"),
        step_number: z.number().int().min(1).describe("1-based step number to edit"),
        action: z.string().optional().describe("New action text"),
        data: z.string().optional().describe("New data text"),
        result: z.string().optional().describe("New expected result text"),
      }),
      outputSchema: z.object({
        key: z.string(),
        stepNumber: z.number(),
        stepId: z.string(),
        updatedFields: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, step_number, action, data, result }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const stepInput: Record<string, string> = {};
      if (action !== undefined) stepInput.action = action;
      if (data !== undefined) stepInput.data = data;
      if (result !== undefined) stepInput.result = result;
      if (!Object.keys(stepInput).length) {
        throw new XrayToolError("Provide at least one of action/data/result.");
      }

      const lookup = await client.graphql<{
        getTests: { results: Array<{ steps: Array<{ id: string }> }> };
      }>(
        `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { steps { id } } } }`,
        { jql: `key = ${jqlQuote(test_key)}` },
        { signal },
      );
      const steps = lookup.getTests.results[0]?.steps;
      if (!steps) throw new XrayToolError(`Test ${test_key} not found.`);
      const step = steps[step_number - 1];
      if (!step) throw new XrayToolError(`Step ${step_number} not found — test has ${steps.length} steps.`);

      await client.graphql(
        `mutation ($stepId: String!, $step: UpdateStepInput!) {
          updateTestStep(stepId: $stepId, step: $step) { warnings }
        }`,
        { stepId: step.id, step: stepInput },
        { signal },
      );
      const updatedFields = Object.keys(stepInput);
      return toolResult(`Step ${step_number} of **${test_key}** updated (${updatedFields.join(", ")}).`, {
        key: test_key,
        stepNumber: step_number,
        stepId: step.id,
        updatedFields,
      });
    },
  );
}
