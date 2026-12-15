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
  reportProgress,
  str,
  strList,
  strOrNull,
  toList,
  toolResult,
  withWarnings,
  XrayToolError,
} from "../helpers.js";
import {
  getProjectTestTypes,
  pickTestType,
  resolveIssueId,
  resolveIssueIds,
  resolveProjectId,
  untilIndexed,
} from "../lookups.js";

const testTypeName = z
  .string()
  .describe(
    'Test type name as configured in the project, e.g. "Manual Feature Test" (see the error message for the list). ' +
      "The stock names Manual / Cucumber / Generic also work. Omit for the project's default type.",
  );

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
      description:
        "Search tests by project, labels, component, Xray repository folder and/or any JQL, with paging. " +
        "Give at least a project_key or a jql.",
      inputSchema: z.object({
        project_key: z.string().optional().describe("Jira project key, e.g. OEP"),
        jql: z
          .string()
          .optional()
          .describe('Extra JQL, ANDed with the other filters, e.g. status = "Ready for execution"'),
        labels: listInput("Labels to filter (any of)").optional(),
        component: z.string().optional().describe("Component name to filter"),
        folder_path: z
          .string()
          .optional()
          .describe('Xray test repository folder, e.g. "/Payments/Refunds" (needs project_key)'),
        include_subfolders: z.boolean().default(true).describe("With folder_path: include tests in subfolders"),
        ...pagingInput,
      }),
      outputSchema: z.object({
        ...pagingOutput,
        tests: z.array(
          z.object({
            key: z.string(),
            issueId: z.string(),
            summary: z.string(),
            status: z.string().nullable(),
            priority: z.string().nullable(),
            testType: z.string().nullable(),
            folder: z.string().nullable(),
          }),
        ),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, jql: extraJql, labels, component, folder_path, include_subfolders, limit, start }, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (!project_key && !extraJql) throw new XrayToolError("Provide project_key or jql.");
      if (folder_path && !project_key) throw new XrayToolError("folder_path needs project_key.");

      const clauses: string[] = [];
      if (project_key) clauses.push(`project = ${jqlQuote(project_key)} AND issuetype = "Test"`);
      const labelList = toList(labels);
      if (labelList.length) clauses.push(`labels in (${labelList.map(jqlQuote).join(", ")})`);
      if (component) clauses.push(`component = ${jqlQuote(component)}`);
      if (extraJql) clauses.push(project_key ? `(${extraJql})` : extraJql);
      const jql = clauses.join(" AND ");

      const variables: Record<string, unknown> = { jql, limit, start };
      if (folder_path && project_key) {
        variables.projectId = await resolveProjectId(client, project_key, { signal });
        variables.folder = { path: folder_path, includeDescendants: include_subfolders };
      }

      const data = await client.graphql<{
        getTests: {
          total: number;
          results: Array<{
            issueId: string;
            jira: { key: string; summary: string; status: unknown; priority: unknown };
            testType: { name: string } | null;
            folder: { path: string } | null;
          }>;
        };
      }>(
        `query ($jql: String, $projectId: String, $folder: FolderSearchInput, $limit: Int!, $start: Int) {
          getTests(jql: $jql, projectId: $projectId, folder: $folder, limit: $limit, start: $start) {
            total
            results {
              issueId
              jira(fields: ["key", "summary", "status", "priority"])
              testType { name }
              folder { path }
            }
          }
        }`,
        variables,
        { signal },
      );

      const tests = data.getTests.results.map((t) => ({
        key: str(t.jira.key),
        issueId: t.issueId,
        summary: str(t.jira.summary),
        status: strOrNull(t.jira.status),
        priority: strOrNull(t.jira.priority),
        testType: t.testType?.name ?? null,
        folder: t.folder?.path ?? null,
      }));
      const page = pageInfo(data.getTests.total, start, tests.length);
      const structured = { ...page, tests };
      if (!tests.length) return toolResult("No tests found.", structured);

      const lines = tests.map((t) => `- **${t.key}**: ${t.summary} [${t.testType ?? "?"}] (${t.status ?? ""})`);
      return toolResult(
        `Found ${page.total} tests (showing ${start + 1}-${start + tests.length}):\n\n${lines.join("\n")}${moreHint(page)}`,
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
        folder: z.string().nullable().describe("Xray test repository folder path"),
        gherkin: z.string().nullable().describe("Gherkin definition (Gherkin-kind types)"),
        unstructured: z.string().nullable().describe("Unstructured definition (Unstructured-kind types)"),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_key }, ctx) => {
      const test = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getTests: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown>;
                testType: { name: string } | null;
                steps: Array<{ id: string; action: string; data: string; result: string }> | null;
                folder: { path: string } | null;
                gherkin: string | null;
                unstructured: string | null;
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
              folder { path }
              gherkin
              unstructured
              preconditions(limit: 100) {
                total
                results { issueId jira(fields: ["key", "summary"]) }
              }
            }
          }
        }`,
            { jql: `key = ${jqlQuote(test_key)}` },
            { signal: ctx.mcpReq.signal },
          );
          return data.getTests.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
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
        folder: test.folder?.path ?? null,
        gherkin: test.gherkin || null,
        unstructured: test.unstructured || null,
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Type**: ${structured.testType ?? "Unknown"}\n`;
      md += `- **Status**: ${structured.status ?? ""}\n`;
      md += `- **Priority**: ${structured.priority ?? ""}\n`;
      if (structured.labels.length) md += `- **Labels**: ${structured.labels.join(", ")}\n`;
      if (structured.folder) md += `- **Folder**: ${structured.folder}\n`;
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

      if (structured.gherkin) md += `\n## Gherkin\n\`\`\`gherkin\n${structured.gherkin}\n\`\`\`\n`;
      if (structured.unstructured) md += `\n## Definition\n${structured.unstructured}\n`;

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
        test_type: testTypeName.optional(),
        gherkin: z.string().optional().describe("Gherkin definition (for Gherkin/Cucumber-kind types)"),
        unstructured: z.string().optional().describe("Unstructured definition (for Unstructured/Generic-kind types)"),
        steps: z
          .array(stepInput)
          .optional()
          .describe("Ordered manual steps (Action/Data/Expected) — for Steps-kind (manual) types"),
        labels: listInput("Labels").optional(),
        folder_path: z
          .string()
          .optional()
          .describe('Xray test repository folder to file the test in, e.g. "/Payments"'),
        precondition_keys: listInput("Precondition issue keys to link").optional(),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        testType: z.string(),
        testTypeKind: z.enum(["Steps", "Gherkin", "Unstructured"]),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async (
      {
        project_key,
        summary,
        description,
        test_type,
        gherkin,
        unstructured,
        steps,
        labels,
        folder_path,
        precondition_keys,
      },
      ctx,
    ) => {
      const signal = ctx.mcpReq.signal;
      const { types, defaultType } = await getProjectTestTypes(client, project_key, { signal });
      const type = pickTestType(types, defaultType, test_type);
      const mismatch =
        (steps?.length && type.kind !== "Steps" && "steps") ||
        (gherkin && type.kind !== "Gherkin" && "gherkin") ||
        (unstructured && type.kind !== "Unstructured" && "unstructured");
      if (mismatch) {
        throw new XrayToolError(
          `"${mismatch}" does not fit test type "${type.name}" (kind ${type.kind}). ` +
            "Use steps for Steps types, gherkin for Gherkin types, unstructured for Unstructured types.",
        );
      }

      const jiraFields: Record<string, unknown> = {
        summary,
        project: { key: project_key },
      };
      if (description) jiraFields.description = description;
      const labelList = toList(labels);
      if (labelList.length) jiraFields.labels = labelList;

      const variables: Record<string, unknown> = {
        testType: { id: type.id },
        jira: { fields: jiraFields },
      };
      if (folder_path) variables.folderPath = folder_path;
      const preconditionKeys = toList(precondition_keys);
      if (preconditionKeys.length) {
        const pre = await resolveIssueIds(client, "precondition", preconditionKeys, { signal });
        if (pre.missing.length) throw new XrayToolError(`Preconditions not found: ${pre.missing.join(", ")}`);
        variables.preconditionIssueIds = pre.issueIds;
      }
      if (gherkin) variables.gherkin = gherkin;
      if (unstructured) variables.unstructured = unstructured;
      if (steps?.length) {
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
        `mutation ($testType: UpdateTestTypeInput, $jira: JSON!, $gherkin: String, $unstructured: String, $steps: [CreateStepInput], $folderPath: String, $preconditionIssueIds: [String]) {
          createTest(testType: $testType, jira: $jira, gherkin: $gherkin, unstructured: $unstructured, steps: $steps, folderPath: $folderPath, preconditionIssueIds: $preconditionIssueIds) {
            test { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        variables,
        { signal },
      );

      const t = data.createTest.test;
      const warnings = data.createTest.warnings ?? [];
      return toolResult(withWarnings(`Test created: **${t.jira.key}** — ${t.jira.summary}`, warnings), {
        key: t.jira.key,
        issueId: t.issueId,
        summary: t.jira.summary,
        testType: type.name,
        testTypeKind: type.kind,
        warnings,
      });
    },
  );

  server.registerTool(
    "update_test",
    {
      title: "Update test",
      description:
        "Update a test's Xray data: type, Gherkin or unstructured definition, and repository folder. " +
        "Jira fields (summary, description, labels) are not Xray data — they are reported back as not applied; use a Jira tool for those.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key to update"),
        test_type: testTypeName.optional().describe("Change the test type (name as configured in the project)"),
        gherkin: z.string().optional().describe("Replace the Gherkin definition (Gherkin-kind types)"),
        unstructured: z.string().optional().describe("Replace the unstructured definition (Unstructured-kind types)"),
        folder_path: z.string().optional().describe('Move the test to this repository folder, e.g. "/Payments"'),
        summary: z.string().optional().describe("Not applied (Jira field) — reported back"),
        description: z.string().optional().describe("Not applied (Jira field) — reported back"),
        labels: listInput("Not applied (Jira field) — reported back").optional(),
      }),
      outputSchema: z.object({
        key: z.string(),
        testTypeChangedTo: z.string().nullable(),
        updated: z.array(z.string()).describe("Xray fields that were changed"),
        jiraFieldsNotApplied: z
          .array(z.string())
          .describe("Requested Jira fields this server cannot update (use a Jira tool)"),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, test_type, gherkin, unstructured, folder_path, summary, description, labels }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const jiraFields = Object.entries({ summary, description, labels })
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);
      const updated: string[] = [];
      let newType: string | null = null;

      if (test_type || gherkin !== undefined || unstructured !== undefined || folder_path) {
        const test = await untilIndexed(
          async () => {
            const lookup = await client.graphql<{
              getTests: { results: Array<{ issueId: string; projectId: string }> };
            }>(
              `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { issueId projectId } } }`,
              { jql: `key = ${jqlQuote(test_key)}` },
              { signal },
            );
            return lookup.getTests.results[0];
          },
          { signal },
        );
        if (!test) throw new XrayToolError(`Test ${test_key} not found.`);

        if (test_type) {
          const { types, defaultType } = await getProjectTestTypes(client, test.projectId, { signal });
          const type = pickTestType(types, defaultType, test_type);
          await client.graphql(
            `mutation ($issueId: String!, $testType: UpdateTestTypeInput!) {
              updateTestType(issueId: $issueId, testType: $testType) { issueId }
            }`,
            { issueId: test.issueId, testType: { id: type.id } },
            { signal },
          );
          newType = type.name;
          updated.push("testType");
        }
        if (gherkin !== undefined) {
          await client.graphql(
            `mutation ($issueId: String!, $gherkin: String!) {
              updateGherkinTestDefinition(issueId: $issueId, gherkin: $gherkin) { issueId }
            }`,
            { issueId: test.issueId, gherkin },
            { signal },
          );
          updated.push("gherkin");
        }
        if (unstructured !== undefined) {
          await client.graphql(
            `mutation ($issueId: String!, $unstructured: String!) {
              updateUnstructuredTestDefinition(issueId: $issueId, unstructured: $unstructured) { issueId }
            }`,
            { issueId: test.issueId, unstructured },
            { signal },
          );
          updated.push("unstructured");
        }
        if (folder_path) {
          await client.graphql(
            `mutation ($issueId: String!, $folderPath: String!) { updateTestFolder(issueId: $issueId, folderPath: $folderPath) }`,
            { issueId: test.issueId, folderPath: folder_path },
            { signal },
          );
          updated.push("folder");
        }
      }

      let md = updated.length
        ? `Test **${test_key}** updated (${updated.join(", ")}).`
        : `Test **${test_key}**: no Xray fields to update.`;
      if (newType) md += ` Type changed to ${newType}.`;
      if (jiraFields.length) {
        md += `\n\n_Not applied: ${jiraFields.join(", ")} — these are Jira fields; update them with a Jira tool._`;
      }
      return toolResult(md, { key: test_key, testTypeChangedTo: newType, updated, jiraFieldsNotApplied: jiraFields });
    },
  );

  server.registerTool(
    "add_test_steps",
    {
      title: "Add test steps",
      description:
        "Add manual steps (Action/Data/Expected) to a Steps-kind test — appended, or inserted at a position. Use this to populate an empty test stub. Reports progress per step.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key to populate, e.g. CLCWP-3468"),
        steps: z.array(stepInput).min(1).describe("Ordered manual steps to add, in execution order"),
        position: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Insert the steps so the first becomes step N (1-based); omit to append at the end"),
      }),
      outputSchema: z.object({
        key: z.string(),
        testType: z.string().nullable(),
        addedStepIds: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ test_key, steps, position }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const test = await untilIndexed(
        async () => {
          const lookup = await client.graphql<{
            getTests: { results: Array<{ issueId: string; testType: { name: string } | null }> };
          }>(
            `query ($jql: String!) {
          getTests(jql: $jql, limit: 1) { results { issueId testType { name } } }
        }`,
            { jql: `key = ${jqlQuote(test_key)}` },
            { signal },
          );
          return lookup.getTests.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!test) throw new XrayToolError(`Test ${test_key} not found.`);

      // Sequential on purpose: Xray adds in call order.
      const addedStepIds: string[] = [];
      for (const [i, s] of steps.entries()) {
        const res = await client.graphql<{ addTestStep: { id: string } }>(
          `mutation ($issueId: String!, $step: CreateStepInput!, $position: Int) {
            addTestStep(issueId: $issueId, step: $step, position: $position) { id }
          }`,
          {
            issueId: test.issueId,
            step: { action: s.action, data: s.data ?? "", result: s.result ?? "" },
            // Xray positions are 1-based, like step numbers.
            position: position === undefined ? undefined : position + i,
          },
          { signal },
        );
        addedStepIds.push(res?.addTestStep?.id ?? "");
        await reportProgress(ctx, i + 1, steps.length, `Added step ${i + 1} of ${steps.length}`);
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

      const steps = await untilIndexed(
        async () => {
          const lookup = await client.graphql<{
            getTests: { results: Array<{ steps: Array<{ id: string }> }> };
          }>(
            `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { steps { id } } } }`,
            { jql: `key = ${jqlQuote(test_key)}` },
            { signal },
          );
          return lookup.getTests.results[0]?.steps;
        },
        { signal: ctx.mcpReq.signal },
      );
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

  server.registerTool(
    "remove_test_steps",
    {
      title: "Remove test steps",
      description:
        "Remove steps from a test's definition — the given 1-based step numbers, or all steps. Later steps move up. Existing test runs keep their copy until reset_test_run.",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key"),
        step_numbers: z.array(z.number().int().min(1)).optional().describe("1-based step numbers to remove"),
        all: z.boolean().optional().describe("Remove every step"),
      }),
      outputSchema: z.object({
        key: z.string(),
        removedStepNumbers: z.array(z.number()),
        remainingSteps: z.number(),
      }),
      annotations: ANNOTATIONS.destructive,
    },
    async ({ test_key, step_numbers, all }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const numbers = [...new Set(step_numbers ?? [])].sort((a, b) => a - b);
      if (!all && !numbers.length) throw new XrayToolError("Provide step_numbers or all: true.");
      if (all && numbers.length) throw new XrayToolError("Use either step_numbers or all, not both.");

      const test = await untilIndexed(
        async () => {
          const lookup = await client.graphql<{
            getTests: { results: Array<{ issueId: string; steps: Array<{ id: string }> | null }> };
          }>(
            `query ($jql: String!) { getTests(jql: $jql, limit: 1) { results { issueId steps { id } } } }`,
            { jql: `key = ${jqlQuote(test_key)}` },
            { signal },
          );
          return lookup.getTests.results[0];
        },
        { signal },
      );
      if (!test) throw new XrayToolError(`Test ${test_key} not found.`);
      const steps = test.steps ?? [];

      if (all) {
        await client.graphql(
          `mutation ($issueId: String!) { removeAllTestSteps(issueId: $issueId) }`,
          { issueId: test.issueId },
          { signal },
        );
        return toolResult(`Removed all ${steps.length} step(s) from **${test_key}**.`, {
          key: test_key,
          removedStepNumbers: steps.map((_, i) => i + 1),
          remainingSteps: 0,
        });
      }

      const outOfRange = numbers.filter((n) => n > steps.length);
      if (outOfRange.length) {
        throw new XrayToolError(`Step(s) ${outOfRange.join(", ")} not found — test has ${steps.length} steps.`);
      }
      // Resolve every id before removing anything, so numbering is taken from one snapshot.
      const ids = numbers.map((n) => steps[n - 1]?.id ?? "");
      for (const [i, stepId] of ids.entries()) {
        await client.graphql(`mutation ($stepId: String!) { removeTestStep(stepId: $stepId) }`, { stepId }, { signal });
        await reportProgress(ctx, i + 1, ids.length, `Removed step ${numbers[i]}`);
      }
      return toolResult(`Removed step(s) ${numbers.join(", ")} from **${test_key}**.`, {
        key: test_key,
        removedStepNumbers: numbers,
        remainingSteps: steps.length - numbers.length,
      });
    },
  );
}
