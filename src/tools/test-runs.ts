import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { RequestOptions, XrayCloudClient } from "../client.js";
import { ANNOTATIONS, jqlQuote, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { untilIndexed } from "../lookups.js";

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

interface RunStep {
  id: string;
  action: string | null;
  status: { name: string } | null;
  comment: string | null;
  actualResult: string | null;
}
interface TestRun {
  id: string;
  status: { name: string } | null;
  test: { jira: { key: string } } | null;
  steps: RunStep[];
}

/** Resolve a single test run (and its steps, with ids) from an execution key + test key. */
async function findRun(
  client: XrayCloudClient,
  executionKey: string,
  testKey: string,
  opts?: RequestOptions,
): Promise<TestRun> {
  type Exec = { issueId: string; testRuns: { results: TestRun[] } };
  const matches = (r: TestRun) => r.test?.jira?.key?.toUpperCase() === testKey.toUpperCase();
  let exec: Exec | undefined;
  // Retry through index lag: the execution may be brand new, or the test just added to it.
  const run = await untilIndexed(async () => {
    const data = await client.graphql<{
      getTestExecutions: {
        results: Array<{ issueId: string; testRuns: { results: TestRun[] } }>;
      };
    }>(
      `query ($jql: String!) {
        getTestExecutions(jql: $jql, limit: 1) {
          results {
            issueId
            testRuns(limit: 100) {
              results {
                id
                status { name }
                test { jira(fields: ["key"]) }
                steps { id action status { name } comment actualResult }
              }
            }
          }
        }
      }`,
      { jql: `key = ${jqlQuote(executionKey)}` },
      opts,
    );
    exec = data.getTestExecutions.results[0];
    return exec?.testRuns.results.find(matches);
  }, opts);

  if (!exec) throw new XrayToolError(`Test execution ${executionKey} not found.`);
  if (!run) throw new XrayToolError(`Test ${testKey} not found in execution ${executionKey}.`);
  return run;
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

export function registerTestRunTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "get_test_run",
    {
      title: "Get test run",
      description:
        "Get a test run within an execution: its run id, overall status, and each step's id + per-step status/actual result. Use this to find step ids before updating steps.",
      inputSchema: z.object(runKeys),
      outputSchema: z.object({
        ...runRef,
        status: z.string().nullable(),
        steps: z.array(
          z.object({
            number: z.number().describe("1-based step number"),
            id: z.string(),
            action: z.string(),
            status: z.string().describe("Step status; TODO when not yet executed"),
            actualResult: z.string().nullable(),
            comment: z.string().nullable(),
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
        steps: run.steps.map((s, i) => ({
          number: i + 1,
          id: s.id,
          action: s.action ?? "",
          status: s.status?.name ?? "TODO",
          actualResult: s.actualResult || null,
          comment: s.comment || null,
        })),
      };

      let md = `# Test run: ${test_key} in ${test_execution_key}\n`;
      md += `- runId: ${run.id}\n- Overall status: ${structured.status ?? "?"}\n\n`;
      md += `## Steps (${structured.steps.length})\n`;
      for (const s of structured.steps) {
        md += `${s.number}. [${s.status}] ${s.action}`;
        if (s.actualResult) md += `\n   actual: ${s.actualResult}`;
        if (s.comment) md += `\n   comment: ${s.comment}`;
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
      const step = run.steps[step_number - 1];
      if (!step) {
        throw new XrayToolError(`Step ${step_number} not found — run has ${run.steps.length} steps.`);
      }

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
}
