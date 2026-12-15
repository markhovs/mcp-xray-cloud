import { readFileSync } from "fs";
import { basename, extname } from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XrayCloudClient } from "../client.js";
import { textResult, errorResult, ANNOTATIONS, jqlQuote } from "../helpers.js";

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

// Read files from disk and turn them into Xray AttachmentDataInput evidence (base64, MIME by extension).
function filesToEvidence(paths: string[]): Array<{ filename: string; mimeType: string; data: string }> {
  return paths.map((p) => ({
    filename: basename(p),
    mimeType: MIME_BY_EXT[extname(p).toLowerCase()] ?? "application/octet-stream",
    data: readFileSync(p).toString("base64"),
  }));
}

interface RunStep {
  id: string;
  action: string;
  status: { name: string } | null;
  comment: string;
  actualResult: string;
}
interface TestRun {
  id: string;
  status: { name: string } | null;
  test: { jira: { key: string } };
  steps: RunStep[];
}

// Resolve a single test run (and its steps, with ids) from an execution key + test key.
async function findRun(
  client: XrayCloudClient,
  executionKey: string,
  testKey: string,
): Promise<{ run?: TestRun; error?: string }> {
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
  );

  const exec = data.getTestExecutions.results[0];
  if (!exec) return { error: `Test execution ${executionKey} not found.` };
  const run = exec.testRuns.results.find((r) => r.test?.jira?.key === testKey);
  if (!run) return { error: `Test ${testKey} not found in execution ${executionKey}.` };
  return { run };
}

const evidenceSchema = z
  .array(
    z.object({
      filename: z.string().describe("File name, e.g. step1-response.json"),
      mime_type: z.string().describe("MIME type, e.g. application/json or image/png"),
      data: z.string().describe("Base64-encoded file content"),
    }),
  )
  .describe("Evidence attachments (base64)");

export function registerTestRunTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "get_test_run",
    {
      title: "Get test run",
      description: "Get a test run within an execution: its run id, overall status, and each step's id + per-step status/actual result. Use this to find step ids before updating steps.",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
      },
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ test_execution_key, test_key }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        let md = `# Test run: ${test_key} in ${test_execution_key}\n`;
        md += `- runId: ${run!.id}\n- Overall status: ${run!.status?.name ?? "?"}\n\n`;
        md += `## Steps (${run!.steps.length})\n`;
        run!.steps.forEach((s, i) => {
          md += `${i + 1}. [${s.status?.name ?? "TODO"}] ${s.action ?? ""}`;
          if (s.actualResult) md += `\n   actual: ${s.actualResult}`;
          if (s.comment) md += `\n   comment: ${s.comment}`;
          md += "\n";
        });
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_test_run_status",
    {
      title: "Update test run status",
      description: "Update the overall status (and optional comment) of a test run within a test execution",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
        status: z.enum(["PASSED", "FAILED", "TODO", "EXECUTING", "ABORTED"]).describe("New overall status"),
        comment: z.string().optional().describe("Run-level comment"),
      },
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, status, comment }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        await client.graphql(
          `mutation ($id: String!, $status: String!) { updateTestRunStatus(id: $id, status: $status) }`,
          { id: run!.id, status },
        );
        if (comment) {
          await client.graphql(
            `mutation ($id: String!, $comment: String!) { updateTestRunComment(id: $id, comment: $comment) }`,
            { id: run!.id, comment },
          );
        }
        return textResult(
          `Test run for **${test_key}** in **${test_execution_key}** set to **${status}**.`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_test_run_step",
    {
      title: "Update test run step",
      description: "Update one step of a test run: any of status, comment, actual result, linked defects, and evidence (one call sets all provided fields).",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
        step_number: z
          .number()
          .min(1)
          .describe("1-based step number as shown in the test case / get_test_run"),
        status: z.string().optional().describe("Step status, e.g. PASSED, FAILED, TODO, EXECUTING"),
        comment: z.string().optional().describe("Step comment"),
        actual_result: z.string().optional().describe("Observed actual result for this step"),
        defect_keys: z
          .array(z.string())
          .optional()
          .describe("Defect issue keys to link to this step, e.g. [\"CLCWP-9999\"]"),
        evidence: evidenceSchema.optional(),
        evidence_paths: z
          .array(z.string())
          .optional()
          .describe("Local file paths to attach as evidence; the server reads & base64-encodes them, e.g. [\"/tmp/cwp_step1_resp.json\"]"),
      },
      annotations: ANNOTATIONS.destructive,
    },
    async ({ test_execution_key, test_key, step_number, status, comment, actual_result, defect_keys, evidence, evidence_paths }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        const step = run!.steps[step_number - 1];
        if (!step) {
          return errorResult(`Step ${step_number} not found — run has ${run!.steps.length} steps.`);
        }

        const updateData: Record<string, unknown> = {};
        if (status) updateData.status = status;
        if (comment !== undefined) updateData.comment = comment;
        if (actual_result !== undefined) updateData.actualResult = actual_result;
        if (defect_keys?.length) updateData.defects = { add: defect_keys };
        const stepEvidence = [
          ...(evidence?.map((e) => ({ filename: e.filename, mimeType: e.mime_type, data: e.data })) ?? []),
          ...(evidence_paths?.length ? filesToEvidence(evidence_paths) : []),
        ];
        if (stepEvidence.length) {
          updateData.evidence = { add: stepEvidence };
        }
        if (!Object.keys(updateData).length) {
          return errorResult("Nothing to update — provide at least one of status/comment/actual_result/defect_keys/evidence.");
        }

        const data = await client.graphql<{
          updateTestRunStep: { addedDefects: string[]; warnings: string[] };
        }>(
          `mutation ($testRunId: String!, $stepId: String!, $updateData: UpdateTestRunStepInput!) {
            updateTestRunStep(testRunId: $testRunId, stepId: $stepId, updateData: $updateData) {
              addedDefects
              warnings
            }
          }`,
          { testRunId: run!.id, stepId: step.id, updateData },
        );

        const parts = Object.keys(updateData);
        let md = `Step ${step_number} of **${test_key}** in **${test_execution_key}** updated (${parts.join(", ")}).`;
        if (data.updateTestRunStep.warnings?.length) {
          md += `\n\nWarnings: ${data.updateTestRunStep.warnings.join(", ")}`;
        }
        return textResult(md);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_test_run",
    {
      title: "Update test run",
      description: "Update run-level fields: comment, assignee, executor, and started/finished timestamps (ISO 8601).",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
        comment: z.string().optional().describe("Run-level comment"),
        assignee_id: z.string().optional().describe("Atlassian accountId to assign the run to"),
        executed_by_id: z.string().optional().describe("Atlassian accountId of the executor"),
        started_on: z.string().optional().describe("ISO 8601 start timestamp"),
        finished_on: z.string().optional().describe("ISO 8601 finish timestamp"),
      },
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key, comment, assignee_id, executed_by_id, started_on, finished_on }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        const args: string[] = ["$id: String!"];
        const uses: string[] = ["id: $id"];
        const variables: Record<string, unknown> = { id: run!.id };
        const add = (name: string, gqlType: string, value: unknown) => {
          if (value === undefined) return;
          args.push(`$${name}: ${gqlType}`);
          uses.push(`${name}: $${name}`);
          variables[name] = value;
        };
        add("comment", "String", comment);
        add("assigneeId", "String", assignee_id);
        add("executedById", "String", executed_by_id);
        add("startedOn", "String", started_on);
        add("finishedOn", "String", finished_on);

        if (uses.length === 1) {
          return errorResult("Nothing to update — provide at least one field.");
        }

        await client.graphql(
          `mutation (${args.join(", ")}) {
            updateTestRun(${uses.join(", ")}) { warnings }
          }`,
          variables,
        );
        return textResult(`Run-level fields updated for **${test_key}** in **${test_execution_key}**.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_evidence_to_test_run",
    {
      title: "Add evidence to test run",
      description: "Attach run-level evidence (base64 files) to a test run.",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
        evidence: evidenceSchema.optional(),
        evidence_paths: z
          .array(z.string())
          .optional()
          .describe("Local file paths to attach as evidence; the server reads & base64-encodes them"),
      },
      annotations: ANNOTATIONS.additive,
    },
    async ({ test_execution_key, test_key, evidence, evidence_paths }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        const allEvidence = [
          ...(evidence?.map((e) => ({ filename: e.filename, mimeType: e.mime_type, data: e.data })) ?? []),
          ...(evidence_paths?.length ? filesToEvidence(evidence_paths) : []),
        ];
        if (!allEvidence.length) {
          return errorResult("Provide at least one of evidence or evidence_paths.");
        }

        await client.graphql(
          `mutation ($id: String!, $evidence: [AttachmentDataInput]!) {
            addEvidenceToTestRun(id: $id, evidence: $evidence) { addedEvidence warnings }
          }`,
          { id: run!.id, evidence: allEvidence },
        );
        return textResult(`Added ${allEvidence.length} evidence file(s) to the run for **${test_key}**.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_defects_to_test_run",
    {
      title: "Add defects to test run",
      description: "Link defect issues to the whole test run (not a specific step).",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
        defect_keys: z.array(z.string()).min(1).describe("Defect issue keys, e.g. [\"CLCWP-9999\"]"),
      },
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_execution_key, test_key, defect_keys }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        const data = await client.graphql<{
          addDefectsToTestRun: { addedDefects: string[]; warnings: string[] };
        }>(
          `mutation ($id: String!, $issues: [String]!) {
            addDefectsToTestRun(id: $id, issues: $issues) { addedDefects warnings }
          }`,
          { id: run!.id, issues: defect_keys },
        );
        const added = data.addDefectsToTestRun.addedDefects?.length ?? 0;
        return textResult(`Linked ${added} defect(s) to the run for **${test_key}**.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "reset_test_run",
    {
      title: "Reset test run",
      description: "Reset a test run so its steps re-sync with the current test definition (use after the test's steps were changed). Clears any results already entered on the run.",
      inputSchema: {
        test_execution_key: z.string().describe("Test execution issue key"),
        test_key: z.string().describe("Test issue key"),
      },
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_execution_key, test_key }) => {
      try {
        const { run, error } = await findRun(client, test_execution_key, test_key);
        if (error) return errorResult(error);

        await client.graphql(`mutation ($id: String!) { resetTestRun(id: $id) }`, { id: run!.id });
        return textResult(
          `Test run for **${test_key}** in **${test_execution_key}** reset & re-synced to the current test definition.`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
