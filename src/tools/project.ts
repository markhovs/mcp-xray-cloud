import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, toolResult, XrayToolError } from "../helpers.js";
import { type IssueKind, KINDS, resolveIssueId, resolveProjectId } from "../lookups.js";

/** One static document per kind, so every delete mutation is schema-checked. */
const DELETE_MUTATIONS: Record<IssueKind, string> = {
  test: `mutation ($issueId: String!) { deleteTest(issueId: $issueId) }`,
  precondition: `mutation ($issueId: String!) { deletePrecondition(issueId: $issueId) }`,
  testPlan: `mutation ($issueId: String!) { deleteTestPlan(issueId: $issueId) }`,
  testSet: `mutation ($issueId: String!) { deleteTestSet(issueId: $issueId) }`,
  testExecution: `mutation ($issueId: String!) { deleteTestExecution(issueId: $issueId) }`,
};

const kindInput = z.enum(["test", "precondition", "test_plan", "test_set", "test_execution"]);
const KIND_BY_INPUT: Record<z.infer<typeof kindInput>, IssueKind> = {
  test: "test",
  precondition: "precondition",
  test_plan: "testPlan",
  test_set: "testSet",
  test_execution: "testExecution",
};

export function registerProjectTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "get_project_settings",
    {
      title: "Get project Xray settings",
      description:
        "A project's Xray configuration: test types (and the default), test-run and step statuses, test environments and defect issue types. Use it to pick valid type names and statuses.",
      inputSchema: z.object({ project_key: z.string().describe("Jira project key") }),
      outputSchema: z.object({
        projectId: z.string(),
        testTypes: z.array(z.object({ name: z.string(), kind: z.string(), isDefault: z.boolean() })),
        runStatuses: z.array(
          z.object({ name: z.string(), final: z.boolean().nullable(), description: z.string().nullable() }),
        ),
        stepStatuses: z.array(z.object({ name: z.string(), testStatus: z.string().nullable() })),
        testEnvironments: z.array(z.string()),
        defectIssueTypes: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const projectId = await resolveProjectId(client, project_key, { signal });
      const data = await client.graphql<{
        getProjectSettings: {
          testEnvironments: string[] | null;
          defectIssueTypes: string[] | null;
          testTypeSettings: {
            testTypes: Array<{ id: string; name: string; kind: string }> | null;
            defaultTestTypeId: string | null;
          } | null;
        } | null;
        getStatuses: Array<{ name: string; final: boolean | null; description: string | null }> | null;
        getStepStatuses: Array<{ name: string; testStatus: { name: string } | null }> | null;
      }>(
        `query ($project: String, $projectId: String) {
          getProjectSettings(projectIdOrKey: $project) {
            testEnvironments
            defectIssueTypes
            testTypeSettings { testTypes { id name kind } defaultTestTypeId }
          }
          getStatuses(projectId: $projectId) { name final description }
          getStepStatuses(projectId: $projectId) { name testStatus { name } }
        }`,
        { project: project_key, projectId },
        { signal },
      );

      const settings = data.getProjectSettings;
      const defaultId = settings?.testTypeSettings?.defaultTestTypeId;
      const structured = {
        projectId,
        testTypes: (settings?.testTypeSettings?.testTypes ?? []).map((t) => ({
          name: t.name,
          kind: t.kind,
          isDefault: t.id === defaultId,
        })),
        runStatuses: (data.getStatuses ?? []).map((s) => ({
          name: s.name,
          final: s.final ?? null,
          description: s.description || null,
        })),
        stepStatuses: (data.getStepStatuses ?? []).map((s) => ({
          name: s.name,
          testStatus: s.testStatus?.name ?? null,
        })),
        testEnvironments: settings?.testEnvironments ?? [],
        defectIssueTypes: settings?.defectIssueTypes ?? [],
      };

      let md = `# Xray settings for ${project_key}\n\n## Test types\n`;
      md += structured.testTypes.map((t) => `- ${t.name} (${t.kind})${t.isDefault ? " — default" : ""}`).join("\n");
      md += `\n\n## Run statuses\n${structured.runStatuses.map((s) => `- ${s.name}${s.final ? " (final)" : ""}`).join("\n")}`;
      md += `\n\n## Step statuses\n${structured.stepStatuses.map((s) => `- ${s.name}`).join("\n")}`;
      if (structured.testEnvironments.length)
        md += `\n\n## Test environments\n${structured.testEnvironments.join(", ")}`;
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "delete_xray_issue",
    {
      title: "Delete Xray issue",
      description:
        "Permanently delete a test, precondition, test plan, test set or test execution (the Jira issue and its Xray data). Cannot be undone. The kind must match the issue.",
      inputSchema: z.object({
        key: z.string().describe("Issue key to delete"),
        kind: kindInput.describe("What the issue is — a safety check against deleting the wrong thing"),
      }),
      outputSchema: z.object({ key: z.string(), kind: z.string(), deleted: z.boolean() }),
      annotations: ANNOTATIONS.destructive,
    },
    async ({ key, kind }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const issueKind = KIND_BY_INPUT[kind];
      // resolveIssueId only finds the key among issues of this kind, so a mismatched kind fails here.
      const issueId = await resolveIssueId(client, issueKind, key, { signal });
      const mutation = DELETE_MUTATIONS[issueKind];
      if (!mutation) throw new XrayToolError(`Cannot delete issues of kind ${kind}.`);
      await client.graphql(mutation, { issueId }, { signal });
      return toolResult(`Deleted ${KINDS[issueKind].label.toLowerCase()} **${key}**.`, { key, kind, deleted: true });
    },
  );
}
