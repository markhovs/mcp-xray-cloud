import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { RequestOptions, XrayCloudClient } from "../client.js";
import {
  ANNOTATIONS,
  listInput,
  moreHint,
  pageInfo,
  pagingInput,
  pagingOutput,
  toList,
  toolResult,
  withWarnings,
  XrayToolError,
} from "../helpers.js";
import { resolveIssueId, resolveIssueIds, untilIndexed } from "../lookups.js";

const MIME_BY_EXT: Record<string, string> = {
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".har": "application/json",
};

interface Evidence {
  filename: string;
  mimeType: string;
  data: string;
}

/** Xray only accepts YYYY-MM-DDTHH:mm:ssZ; normalize any parseable timestamp to that (UTC, no millis). */
function xrayTimestamp(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new XrayToolError(`${field} is not a valid timestamp: ${value}`);
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Read files from disk and turn them into Xray AttachmentDataInput evidence (base64, MIME by extension). */
async function filesToEvidence(paths: readonly string[]): Promise<Evidence[]> {
  return Promise.all(
    paths.map(async (p) => {
      let bytes: Buffer;
      try {
        bytes = await readFile(p);
      } catch (err) {
        throw new XrayToolError(`Cannot read evidence file ${p}: ${(err as Error).message}`);
      }
      return {
        filename: basename(p),
        mimeType: MIME_BY_EXT[extname(p).toLowerCase()] ?? "application/octet-stream",
        data: bytes.toString("base64"),
      };
    }),
  );
}

/** Merge inline base64 evidence and evidence read from local paths. */
async function collectEvidence(
  inline: ReadonlyArray<{ filename: string; mime_type: string; data: string }> | undefined,
  paths: readonly string[] | undefined,
): Promise<Evidence[]> {
  return [
    ...(inline?.map((e) => ({ filename: e.filename, mimeType: e.mime_type, data: e.data })) ?? []),
    ...(paths?.length ? await filesToEvidence(paths) : []),
  ];
}

interface EvidenceRef {
  id: string;
  filename: string;
}
interface RunStep {
  id: string;
  action: string | null;
  status: { name: string } | null;
  comment: string | null;
  actualResult: string | null;
  defects: string[] | null;
  evidence: EvidenceRef[] | null;
}
interface TestRun {
  id: string;
  status: { name: string } | null;
  comment: string | null;
  startedOn: string | null;
  finishedOn: string | null;
  executedById: string | null;
  assigneeId: string | null;
  defects: string[] | null;
  evidence: EvidenceRef[] | null;
  steps: RunStep[] | null;
}

const RUN_FIELDS = `
  id
  status { name }
  comment
  startedOn
  finishedOn
  executedById
  assigneeId
  defects
  evidence { id filename }
  steps { id action status { name } comment actualResult defects evidence { id filename } }
`;

/**
 * Resolve the run of one test in one execution. Looks the run up directly by issue ids, so it
 * works for executions of any size (no first-100-runs limit).
 */
async function findRun(
  client: XrayCloudClient,
  executionKey: string,
  testKey: string,
  opts?: RequestOptions,
): Promise<TestRun> {
  const [execIssueId, testIssueId] = await Promise.all([
    resolveIssueId(client, "testExecution", executionKey, opts),
    resolveIssueId(client, "test", testKey, opts),
  ]);
  // The run may lag behind a test that was just added to the execution.
  const run = await untilIndexed(async () => {
    const data = await client.graphql<{ getTestRun: TestRun | null }>(
      `query ($testIssueId: String, $testExecIssueId: String) {
        getTestRun(testIssueId: $testIssueId, testExecIssueId: $testExecIssueId) { ${RUN_FIELDS} }
      }`,
      { testIssueId, testExecIssueId: execIssueId },
      opts,
    );
    return data.getTestRun ?? undefined;
  }, opts);
  if (!run) throw new XrayToolError(`Test ${testKey} is not in execution ${executionKey}.`);
  return run;
}

/** Resolve a 1-based step number of a run to its step, or throw. */
function stepOf(run: TestRun, stepNumber: number): RunStep {
  const steps = run.steps ?? [];
  const step = steps[stepNumber - 1];
  if (!step) throw new XrayToolError(`Step ${stepNumber} not found — run has ${steps.length} steps.`);
  return step;
}

const runKeys = {
  test_execution_key: z.string().describe("Test execution issue key"),
  test_key: z.string().describe("Test issue key"),
};

const evidenceSchema = z
  .array(
    z.object({
      filename: z.string().describe("File name, e.g. step1-response.json"),
      mime_type: z.string().describe("MIME type, e.g. application/json or image/png"),
      data: z.string().describe("Base64-encoded file content"),
    }),
  )
  .describe("Evidence attachments (base64)");

const runRef = {
  runId: z.string(),
  executionKey: z.string(),
  testKey: z.string(),
};

const evidenceRefOutput = z.array(z.object({ id: z.string(), filename: z.string() }));

export function registerTestRunTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "get_test_run",
    {
      title: "Get test run",
      description:
        "Get a test run within an execution: run id, overall status, timing, run-level defects/evidence, and each step's id, status, actual result, comment, defects and evidence. Use this to find step numbers/ids and evidence ids before updating or removing.",
      inputSchema: z.object(runKeys),
      outputSchema: z.object({
        ...runRef,
        status: z.string().nullable(),
        comment: z.string().nullable(),
        startedOn: z.string().nullable(),
        finishedOn: z.string().nullable(),
        executedById: z.string().nullable(),
        assigneeId: z.string().nullable(),
        defects: z.array(z.string()),
        evidence: evidenceRefOutput,
        steps: z.array(
          z.object({
            number: z.number().describe("1-based step number"),
            id: z.string(),
            action: z.string(),
            status: z.string().describe("Step status; TODO when not yet executed"),
            actualResult: z.string().nullable(),
            comment: z.string().nullable(),
            defects: z.array(z.string()),
            evidence: evidenceRefOutput,
          }),
        ),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_execution_key, test_key }, ctx) => {
      const run = await findRun(client, test_execution_key, test_key, { signal: ctx.mcpReq.signal });

      const structured = {
        runId: run.id,
        executionKey: test_execution_key,
        testKey: test_key,
        status: run.status?.name ?? null,
        comment: run.comment || null,
        startedOn: run.startedOn ?? null,
        finishedOn: run.finishedOn ?? null,
        executedById: run.executedById ?? null,
        assigneeId: run.assigneeId ?? null,
        defects: run.defects ?? [],
        evidence: run.evidence ?? [],
        steps: (run.steps ?? []).map((s, i) => ({
          number: i + 1,
          id: s.id,
          action: s.action ?? "",
          status: s.status?.name ?? "TODO",
          actualResult: s.actualResult || null,
          comment: s.comment || null,
          defects: s.defects ?? [],
          evidence: s.evidence ?? [],
        })),
      };

      let md = `# Test run: ${test_key} in ${test_execution_key}\n`;
      md += `- runId: ${run.id}\n- Overall status: ${structured.status ?? "?"}\n`;
      if (structured.comment) md += `- Comment: ${structured.comment}\n`;
      if (structured.defects.length) md += `- Defects: ${structured.defects.join(", ")}\n`;
      if (structured.evidence.length) md += `- Evidence: ${structured.evidence.map((e) => e.filename).join(", ")}\n`;
      md += `\n## Steps (${structured.steps.length})\n`;
      for (const s of structured.steps) {
        md += `${s.number}. [${s.status}] ${s.action}`;
        if (s.actualResult) md += `\n   actual: ${s.actualResult}`;
        if (s.comment) md += `\n   comment: ${s.comment}`;
        if (s.defects.length) md += `\n   defects: ${s.defects.join(", ")}`;
        if (s.evidence.length) md += `\n   evidence: ${s.evidence.map((e) => e.filename).join(", ")}`;
        md += "\n";
      }
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "update_test_run_status",
    {
      title: "Update test run status",
      description: "Update the overall status (and optional comment) of a test run within a test execution",
      inputSchema: z.object({
        ...runKeys,
        status: z.enum(["PASSED", "FAILED", "TODO", "EXECUTING", "ABORTED"]).describe("New overall status"),
        comment: z.string().optional().describe("Run-level comment"),
      }),
      outputSchema: z.object({
        ...runRef,
        status: z.string(),
        commentUpdated: z.boolean(),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, status, comment }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const run = await findRun(client, test_execution_key, test_key, { signal });

      await client.graphql(
        `mutation ($id: String!, $status: String!) { updateTestRunStatus(id: $id, status: $status) }`,
        { id: run.id, status },
        { signal },
      );
      if (comment) {
        await client.graphql(
          `mutation ($id: String!, $comment: String!) { updateTestRunComment(id: $id, comment: $comment) }`,
          { id: run.id, comment },
          { signal },
        );
      }
      return toolResult(`Test run for **${test_key}** in **${test_execution_key}** set to **${status}**.`, {
        runId: run.id,
        executionKey: test_execution_key,
        testKey: test_key,
        status,
        commentUpdated: !!comment,
      });
    },
  );

  server.registerTool(
    "update_test_run_step",
    {
      title: "Update test run step",
      description:
        "Update one step of a test run: any of status, comment, actual result, linked defects, and evidence (one call sets all provided fields).",
      inputSchema: z.object({
        ...runKeys,
        step_number: z.number().int().min(1).describe("1-based step number as shown in the test case / get_test_run"),
        status: z.string().optional().describe("Step status, e.g. PASSED, FAILED, TODO, EXECUTING"),
        comment: z.string().optional().describe("Step comment"),
        actual_result: z.string().optional().describe("Observed actual result for this step"),
        defect_keys: z
          .array(z.string())
          .optional()
          .describe('Defect issue keys to link to this step, e.g. ["CLCWP-9999"]'),
        evidence: evidenceSchema.optional(),
        evidence_paths: z
          .array(z.string())
          .optional()
          .describe(
            'Local file paths to attach as evidence; the server reads & base64-encodes them, e.g. ["/tmp/cwp_step1_resp.json"]',
          ),
      }),
      outputSchema: z.object({
        ...runRef,
        stepNumber: z.number(),
        stepId: z.string(),
        updatedFields: z.array(z.string()),
        addedDefects: z.array(z.string()),
        evidenceCount: z.number(),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.destructive,
    },
    async (
      {
        test_execution_key,
        test_key,
        step_number,
        status,
        comment,
        actual_result,
        defect_keys,
        evidence,
        evidence_paths,
      },
      ctx,
    ) => {
      const signal = ctx.mcpReq.signal;
      // Read evidence first: a bad path fails before anything is written.
      const stepEvidence = await collectEvidence(evidence, evidence_paths);

      const updateData: Record<string, unknown> = {};
      if (status) updateData.status = status;
      if (comment !== undefined) updateData.comment = comment;
      if (actual_result !== undefined) updateData.actualResult = actual_result;
      if (defect_keys?.length) updateData.defects = { add: defect_keys };
      if (stepEvidence.length) updateData.evidence = { add: stepEvidence };
      if (!Object.keys(updateData).length) {
        throw new XrayToolError(
          "Nothing to update — provide at least one of status/comment/actual_result/defect_keys/evidence.",
        );
      }

      const run = await findRun(client, test_execution_key, test_key, { signal });
      const step = stepOf(run, step_number);

      const data = await client.graphql<{
        updateTestRunStep: { addedDefects: string[] | null; warnings: string[] | null };
      }>(
        `mutation ($testRunId: String!, $stepId: String!, $updateData: UpdateTestRunStepInput!) {
          updateTestRunStep(testRunId: $testRunId, stepId: $stepId, updateData: $updateData) {
            addedDefects
            warnings
          }
        }`,
        { testRunId: run.id, stepId: step.id, updateData },
        { signal },
      );

      const updatedFields = Object.keys(updateData);
      const warnings = data.updateTestRunStep.warnings ?? [];
      const md = `Step ${step_number} of **${test_key}** in **${test_execution_key}** updated (${updatedFields.join(", ")}).`;
      return toolResult(withWarnings(md, warnings), {
        runId: run.id,
        executionKey: test_execution_key,
        testKey: test_key,
        stepNumber: step_number,
        stepId: step.id,
        updatedFields,
        addedDefects: data.updateTestRunStep.addedDefects ?? [],
        evidenceCount: stepEvidence.length,
        warnings,
      });
    },
  );

  server.registerTool(
    "update_test_run",
    {
      title: "Update test run",
      description:
        "Update run-level fields: comment, assignee, executor, and started/finished timestamps (ISO 8601). Xray only accepts finished_on once the run has a final status (e.g. PASSED/FAILED): set the status first.",
      inputSchema: z.object({
        ...runKeys,
        comment: z.string().optional().describe("Run-level comment"),
        assignee_id: z.string().optional().describe("Atlassian accountId to assign the run to"),
        executed_by_id: z.string().optional().describe("Atlassian accountId of the executor"),
        started_on: z.string().optional().describe("Start timestamp (ISO 8601; normalized to UTC seconds)"),
        finished_on: z.string().optional().describe("Finish timestamp (ISO 8601; normalized to UTC seconds)"),
      }),
      outputSchema: z.object({
        ...runRef,
        updatedFields: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, comment, assignee_id, executed_by_id, started_on, finished_on }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const fields = {
        comment,
        assigneeId: assignee_id,
        executedById: executed_by_id,
        startedOn: xrayTimestamp(started_on, "started_on"),
        finishedOn: xrayTimestamp(finished_on, "finished_on"),
      };
      const provided = Object.entries(fields).filter(([, v]) => v !== undefined);
      if (!provided.length) throw new XrayToolError("Nothing to update — provide at least one field.");

      const run = await findRun(client, test_execution_key, test_key, { signal });

      const args = ["$id: String!", ...provided.map(([name]) => `$${name}: String`)];
      const uses = ["id: $id", ...provided.map(([name]) => `${name}: $${name}`)];
      const data = await client.graphql<{ updateTestRun: { warnings: string[] | null } }>(
        `mutation (${args.join(", ")}) {
          updateTestRun(${uses.join(", ")}) { warnings }
        }`,
        { id: run.id, ...Object.fromEntries(provided) },
        { signal },
      );
      const warnings = data?.updateTestRun?.warnings ?? [];
      return toolResult(
        withWarnings(`Run-level fields updated for **${test_key}** in **${test_execution_key}**.`, warnings),
        {
          runId: run.id,
          executionKey: test_execution_key,
          testKey: test_key,
          updatedFields: provided.map(([name]) => name),
          warnings,
        },
      );
    },
  );

  server.registerTool(
    "add_evidence_to_test_run",
    {
      title: "Add evidence to test run",
      description: "Attach run-level evidence (base64 files or local file paths) to a test run.",
      inputSchema: z.object({
        ...runKeys,
        evidence: evidenceSchema.optional(),
        evidence_paths: z
          .array(z.string())
          .optional()
          .describe("Local file paths to attach as evidence; the server reads & base64-encodes them"),
      }),
      outputSchema: z.object({
        ...runRef,
        addedEvidenceIds: z.array(z.string()),
        evidenceCount: z.number(),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ test_execution_key, test_key, evidence, evidence_paths }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const allEvidence = await collectEvidence(evidence, evidence_paths);
      if (!allEvidence.length) throw new XrayToolError("Provide at least one of evidence or evidence_paths.");

      const run = await findRun(client, test_execution_key, test_key, { signal });
      const data = await client.graphql<{
        addEvidenceToTestRun: { addedEvidence: string[] | null; warnings: string[] | null };
      }>(
        `mutation ($id: String!, $evidence: [AttachmentDataInput]!) {
          addEvidenceToTestRun(id: $id, evidence: $evidence) { addedEvidence warnings }
        }`,
        { id: run.id, evidence: allEvidence },
        { signal },
      );
      const warnings = data?.addEvidenceToTestRun?.warnings ?? [];
      return toolResult(
        withWarnings(`Added ${allEvidence.length} evidence file(s) to the run for **${test_key}**.`, warnings),
        {
          runId: run.id,
          executionKey: test_execution_key,
          testKey: test_key,
          addedEvidenceIds: data?.addEvidenceToTestRun?.addedEvidence ?? [],
          evidenceCount: allEvidence.length,
          warnings,
        },
      );
    },
  );

  server.registerTool(
    "add_defects_to_test_run",
    {
      title: "Add defects to test run",
      description: "Link defect issues to the whole test run (not a specific step).",
      inputSchema: z.object({
        ...runKeys,
        defect_keys: z.array(z.string()).min(1).describe('Defect issue keys, e.g. ["CLCWP-9999"]'),
      }),
      outputSchema: z.object({
        ...runRef,
        addedDefects: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_execution_key, test_key, defect_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const run = await findRun(client, test_execution_key, test_key, { signal });

      const data = await client.graphql<{
        addDefectsToTestRun: { addedDefects: string[] | null; warnings: string[] | null };
      }>(
        `mutation ($id: String!, $issues: [String]!) {
          addDefectsToTestRun(id: $id, issues: $issues) { addedDefects warnings }
        }`,
        { id: run.id, issues: defect_keys },
        { signal },
      );
      const addedDefects = data.addDefectsToTestRun.addedDefects ?? [];
      const warnings = data.addDefectsToTestRun.warnings ?? [];
      return toolResult(
        withWarnings(`Linked ${addedDefects.length} defect(s) to the run for **${test_key}**.`, warnings),
        { runId: run.id, executionKey: test_execution_key, testKey: test_key, addedDefects, warnings },
      );
    },
  );

  server.registerTool(
    "reset_test_run",
    {
      title: "Reset test run",
      description:
        "Reset a test run so its steps re-sync with the current test definition (use after the test's steps were changed). Clears any results already entered on the run.",
      inputSchema: z.object(runKeys),
      outputSchema: z.object(runRef),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const run = await findRun(client, test_execution_key, test_key, { signal });

      await client.graphql(`mutation ($id: String!) { resetTestRun(id: $id) }`, { id: run.id }, { signal });
      return toolResult(
        `Test run for **${test_key}** in **${test_execution_key}** reset & re-synced to the current test definition.`,
        { runId: run.id, executionKey: test_execution_key, testKey: test_key },
      );
    },
  );

  server.registerTool(
    "get_test_run_history",
    {
      title: "Get test run history",
      description:
        "Runs of one or more tests across all executions (newest Xray order), optionally filtered by status, executions or a test plan. Use it to see how a test has performed over time.",
      inputSchema: z.object({
        test_keys: listInput("Test issue keys whose runs to list"),
        statuses: listInput("Only runs in these statuses, e.g. FAILED").optional(),
        test_execution_keys: listInput("Only runs in these executions").optional(),
        test_plan_key: z.string().optional().describe("Only runs in executions of this test plan"),
        ...pagingInput,
      }),
      outputSchema: z.object({
        ...pagingOutput,
        runs: z.array(
          z.object({
            runId: z.string(),
            testKey: z.string().nullable(),
            executionKey: z.string().nullable(),
            executionSummary: z.string().nullable(),
            status: z.string().nullable(),
            startedOn: z.string().nullable(),
            finishedOn: z.string().nullable(),
            executedById: z.string().nullable(),
            defects: z.array(z.string()),
          }),
        ),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_keys, statuses, test_execution_keys, test_plan_key, limit, start }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const tests = await resolveIssueIds(client, "test", toList(test_keys), { signal });
      const execKeys = toList(test_execution_keys);
      const execs = execKeys.length ? await resolveIssueIds(client, "testExecution", execKeys, { signal }) : null;
      const planId = test_plan_key ? await resolveIssueId(client, "testPlan", test_plan_key, { signal }) : null;

      const data = await client.graphql<{
        getTestRuns: {
          total: number;
          results: Array<{
            id: string;
            status: { name: string } | null;
            startedOn: string | null;
            finishedOn: string | null;
            executedById: string | null;
            defects: string[] | null;
            test: { jira: { key: string } } | null;
            testExecution: { jira: { key: string; summary: string } } | null;
          }>;
        };
      }>(
        `query ($testIssueIds: [String], $testExecIssueIds: [String], $statuses: [String], $testPlanIssueIds: [String], $limit: Int!, $start: Int) {
          getTestRuns(testIssueIds: $testIssueIds, testExecIssueIds: $testExecIssueIds, statuses: $statuses, testPlanIssueIds: $testPlanIssueIds, limit: $limit, start: $start) {
            total
            results {
              id
              status { name }
              startedOn
              finishedOn
              executedById
              defects
              test { jira(fields: ["key"]) }
              testExecution { jira(fields: ["key", "summary"]) }
            }
          }
        }`,
        {
          testIssueIds: tests.issueIds,
          testExecIssueIds: execs?.issueIds,
          statuses: toList(statuses).length ? toList(statuses) : undefined,
          testPlanIssueIds: planId ? [planId] : undefined,
          limit,
          start,
        },
        { signal },
      );

      const runs = data.getTestRuns.results.map((r) => ({
        runId: r.id,
        testKey: r.test?.jira?.key ?? null,
        executionKey: r.testExecution?.jira?.key ?? null,
        executionSummary: r.testExecution?.jira?.summary ?? null,
        status: r.status?.name ?? null,
        startedOn: r.startedOn ?? null,
        finishedOn: r.finishedOn ?? null,
        executedById: r.executedById ?? null,
        defects: r.defects ?? [],
      }));
      const page = pageInfo(data.getTestRuns.total, start, runs.length);
      const lines = runs.map(
        (r) =>
          `- **${r.executionKey ?? "?"}** (${r.executionSummary ?? ""}) — ${r.testKey ?? "?"}: **${r.status ?? "?"}**` +
          `${r.finishedOn ? ` · finished ${r.finishedOn}` : ""}${r.defects.length ? ` · defects ${r.defects.join(", ")}` : ""}`,
      );
      let md = runs.length ? `Found ${page.total} run(s):\n\n${lines.join("\n")}` : "No runs found.";
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(md + moreHint(page), { ...page, runs });
    },
  );

  server.registerTool(
    "remove_defects_from_test_run",
    {
      title: "Remove defects from test run",
      description:
        "Unlink defects from a test run — from the whole run, or from one step when step_number is given. The defect issues themselves are not changed.",
      inputSchema: z.object({
        ...runKeys,
        defect_keys: listInput("Defect issue keys to unlink"),
        step_number: z.number().int().min(1).optional().describe("1-based step number; omit for run-level defects"),
      }),
      outputSchema: z.object({
        ...runRef,
        stepNumber: z.number().nullable(),
        removedDefects: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, defect_keys, step_number }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const issues = toList(defect_keys);
      if (!issues.length) throw new XrayToolError("Provide at least one defect key.");
      const run = await findRun(client, test_execution_key, test_key, { signal });

      let removed: string[];
      let warnings: string[] = [];
      if (step_number) {
        const step = stepOf(run, step_number);
        const data = await client.graphql<{
          removeDefectsFromTestRunStep: { removedDefects: string[] | null; warnings: string[] | null };
        }>(
          `mutation ($testRunId: String!, $stepId: String!, $issues: [String]!) {
            removeDefectsFromTestRunStep(testRunId: $testRunId, stepId: $stepId, issues: $issues) { removedDefects warnings }
          }`,
          { testRunId: run.id, stepId: step.id, issues },
          { signal },
        );
        removed = data.removeDefectsFromTestRunStep.removedDefects ?? [];
        warnings = data.removeDefectsFromTestRunStep.warnings ?? [];
      } else {
        await client.graphql(
          `mutation ($id: String!, $issues: [String]!) { removeDefectsFromTestRun(id: $id, issues: $issues) }`,
          { id: run.id, issues },
          { signal },
        );
        removed = issues;
      }
      const where = step_number ? `step ${step_number} of the run` : "the run";
      return toolResult(
        withWarnings(`Unlinked ${removed.length} defect(s) from ${where} for **${test_key}**.`, warnings),
        {
          runId: run.id,
          executionKey: test_execution_key,
          testKey: test_key,
          stepNumber: step_number ?? null,
          removedDefects: removed,
          warnings,
        },
      );
    },
  );

  server.registerTool(
    "remove_evidence_from_test_run",
    {
      title: "Remove evidence from test run",
      description:
        "Delete evidence attachments from a test run — run-level, or from one step when step_number is given. Identify them by id or filename (see get_test_run).",
      inputSchema: z.object({
        ...runKeys,
        evidence_ids: listInput("Evidence ids to remove").optional(),
        filenames: listInput("Evidence file names to remove").optional(),
        step_number: z.number().int().min(1).optional().describe("1-based step number; omit for run-level evidence"),
      }),
      outputSchema: z.object({
        ...runRef,
        stepNumber: z.number().nullable(),
        removedEvidence: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, evidence_ids, filenames, step_number }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const evidenceIds = toList(evidence_ids);
      const evidenceFilenames = toList(filenames);
      if (!evidenceIds.length && !evidenceFilenames.length) {
        throw new XrayToolError("Provide evidence_ids or filenames.");
      }
      const run = await findRun(client, test_execution_key, test_key, { signal });
      const vars = {
        evidenceIds: evidenceIds.length ? evidenceIds : undefined,
        evidenceFilenames: evidenceFilenames.length ? evidenceFilenames : undefined,
      };

      type Removed = { removedEvidence: string[] | null; warnings: string[] | null };
      let result: Removed;
      if (step_number) {
        const step = stepOf(run, step_number);
        const data = await client.graphql<{ removeEvidenceFromTestRunStep: Removed }>(
          `mutation ($testRunId: String!, $stepId: String!, $evidenceIds: [String], $evidenceFilenames: [String]) {
            removeEvidenceFromTestRunStep(testRunId: $testRunId, stepId: $stepId, evidenceIds: $evidenceIds, evidenceFilenames: $evidenceFilenames) { removedEvidence warnings }
          }`,
          { testRunId: run.id, stepId: step.id, ...vars },
          { signal },
        );
        result = data.removeEvidenceFromTestRunStep;
      } else {
        const data = await client.graphql<{ removeEvidenceFromTestRun: Removed }>(
          `mutation ($id: String!, $evidenceIds: [String], $evidenceFilenames: [String]) {
            removeEvidenceFromTestRun(id: $id, evidenceIds: $evidenceIds, evidenceFilenames: $evidenceFilenames) { removedEvidence warnings }
          }`,
          { id: run.id, ...vars },
          { signal },
        );
        result = data.removeEvidenceFromTestRun;
      }
      const removed = result.removedEvidence ?? [];
      const warnings = result.warnings ?? [];
      const where = step_number ? `step ${step_number} of the run` : "the run";
      return toolResult(
        withWarnings(`Removed ${removed.length} evidence file(s) from ${where} for **${test_key}**.`, warnings),
        {
          runId: run.id,
          executionKey: test_execution_key,
          testKey: test_key,
          stepNumber: step_number ?? null,
          removedEvidence: removed,
          warnings,
        },
      );
    },
  );
}
