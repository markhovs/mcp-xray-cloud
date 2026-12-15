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
import { resolveIssueId, resolveIssueIds, untilIndexed } from "../lookups.js";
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

const preconditionType = z
  .string()
  .describe('Precondition type name as configured in Xray, e.g. "Manual", "Cucumber", "Generic"');

export function registerPreconditionTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "list_preconditions",
    {
      title: "List preconditions",
      description: "List preconditions in a project and/or matching JQL, with paging",
      inputSchema: z.object({
        project_key: z.string().optional().describe("Jira project key"),
        jql: z.string().optional().describe("Extra JQL, ANDed with the project filter"),
        ...pagingInput,
      }),
      outputSchema: issueListOutput("preconditions"),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, jql, limit, start }, ctx) => {
      const { items, ...page } = await listIssues(client, "precondition", listJql(project_key, jql), limit, start, {
        signal: ctx.mcpReq.signal,
      });
      const structured = { ...page, preconditions: items };
      if (!items.length) return toolResult("No preconditions found.", structured);
      const lines = items.map((p) => `- **${p.key}**: ${p.summary} (${p.status ?? ""})`);
      return toolResult(
        `Found ${page.total} preconditions (showing ${items.length}):\n\n${lines.join("\n")}${moreHint(page)}`,
        structured,
      );
    },
  );

  server.registerTool(
    "get_precondition",
    {
      title: "Get precondition",
      description: "Get a precondition: type, definition, folder and the tests using it (paged via tests_start)",
      inputSchema: z.object({
        precondition_key: z.string().describe("Precondition issue key"),
        tests_start: z.number().int().min(0).default(0).describe("Offset into the tests using it (100 per page)"),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        status: z.string().nullable(),
        preconditionType: z.string().nullable(),
        definition: z.string().nullable(),
        folder: z.string().nullable(),
        tests: z.array(issueSummarySchema),
        testsPage: z.object(pagingOutput),
      }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ precondition_key, tests_start }, ctx) => {
      const pre = await untilIndexed(
        async () => {
          const data = await client.graphql<{
            getPreconditions: {
              results: Array<{
                issueId: string;
                jira: Record<string, unknown> | null;
                preconditionType: { name: string } | null;
                definition: string | null;
                folder: { path: string } | null;
                tests: {
                  total: number;
                  results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }>;
                } | null;
              }>;
            };
          }>(
            `query ($jql: String!, $start: Int) {
              getPreconditions(jql: $jql, limit: 1) {
                results {
                  issueId
                  jira(fields: ["key", "summary", "status"])
                  preconditionType { name }
                  definition
                  folder { path }
                  tests(limit: 100, start: $start) {
                    total
                    results { issueId jira(fields: ["key", "summary", "status"]) }
                  }
                }
              }
            }`,
            { jql: `key = ${jqlQuote(precondition_key)}`, start: tests_start },
            { signal: ctx.mcpReq.signal },
          );
          return data.getPreconditions.results[0];
        },
        { signal: ctx.mcpReq.signal },
      );
      if (!pre) throw new XrayToolError(`Precondition ${precondition_key} not found.`);

      const tests = (pre.tests?.results ?? []).map(issueSummary);
      const structured = {
        key: str(pre.jira?.key),
        issueId: pre.issueId,
        summary: str(pre.jira?.summary),
        status: strOrNull(pre.jira?.status),
        preconditionType: pre.preconditionType?.name ?? null,
        definition: pre.definition || null,
        folder: pre.folder?.path ?? null,
        tests,
        testsPage: pageInfo(pre.tests?.total ?? 0, tests_start, tests.length),
      };

      let md = `# ${structured.key}: ${structured.summary}\n\n`;
      md += `- **Type**: ${structured.preconditionType ?? "?"}\n- **Status**: ${structured.status ?? ""}\n`;
      if (structured.folder) md += `- **Folder**: ${structured.folder}\n`;
      if (structured.definition) md += `\n## Definition\n${structured.definition}\n`;
      md += `\n## Used by ${structured.testsPage.total} test(s)\n`;
      md += tests.map((t) => `- **${t.key}**: ${t.summary}`).join("\n");
      return toolResult(md, structured);
    },
  );

  server.registerTool(
    "create_precondition",
    {
      title: "Create precondition",
      description: "Create a precondition, optionally linked to tests and filed in a repository folder",
      inputSchema: z.object({
        project_key: z.string().describe("Target project key"),
        summary: z.string().describe("Precondition title"),
        description: z.string().optional().describe("Jira description"),
        labels: listInput("Labels").optional(),
        precondition_type: preconditionType.optional().describe("Precondition type; omit for Xray's default"),
        definition: z.string().optional().describe("The precondition text (or Gherkin for Cucumber preconditions)"),
        test_keys: listInput("Tests that need this precondition").optional(),
        folder_path: z.string().optional().describe('Repository folder, e.g. "/Common"'),
      }),
      outputSchema: z.object({
        key: z.string(),
        issueId: z.string(),
        summary: z.string(),
        linkedTestIssueIds: z.array(z.string()),
        notFoundKeys: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async (
      { project_key, summary, description, labels, precondition_type, definition, test_keys, folder_path },
      ctx,
    ) => {
      const signal = ctx.mcpReq.signal;
      const keys = toList(test_keys);
      const tests = keys.length
        ? await resolveIssueIds(client, "test", keys, { signal })
        : { issueIds: [], missing: [] };

      const data = await client.graphql<{
        createPrecondition: {
          precondition: { issueId: string; jira: { key: string; summary: string } };
          warnings: string[] | null;
        };
      }>(
        `mutation ($jira: JSON!, $preconditionType: UpdatePreconditionTypeInput, $definition: String, $testIssueIds: [String], $folderPath: String) {
          createPrecondition(jira: $jira, preconditionType: $preconditionType, definition: $definition, testIssueIds: $testIssueIds, folderPath: $folderPath) {
            precondition { issueId jira(fields: ["key", "summary"]) }
            warnings
          }
        }`,
        {
          jira: jiraFields(project_key, summary, description, labels),
          preconditionType: precondition_type ? { name: precondition_type } : undefined,
          definition,
          testIssueIds: tests.issueIds.length ? tests.issueIds : undefined,
          folderPath: folder_path,
        },
        { signal },
      );

      const p = data.createPrecondition.precondition;
      const warnings = data.createPrecondition.warnings ?? [];
      let md = `Precondition created: **${p.jira.key}** — ${p.jira.summary}`;
      if (tests.issueIds.length) md += ` (linked to ${tests.issueIds.length} test(s))`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), {
        key: p.jira.key,
        issueId: p.issueId,
        summary: p.jira.summary,
        linkedTestIssueIds: tests.issueIds,
        notFoundKeys: tests.missing,
        warnings,
      });
    },
  );

  server.registerTool(
    "update_precondition",
    {
      title: "Update precondition",
      description: "Change a precondition's type, definition and/or repository folder",
      inputSchema: z.object({
        precondition_key: z.string().describe("Precondition issue key"),
        precondition_type: preconditionType.optional(),
        definition: z.string().optional().describe("New definition text"),
        folder_path: z.string().optional().describe("Move to this repository folder"),
      }),
      outputSchema: z.object({ key: z.string(), updated: z.array(z.string()) }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ precondition_key, precondition_type, definition, folder_path }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const data: Record<string, unknown> = {};
      if (precondition_type) data.preconditionType = { name: precondition_type };
      if (definition !== undefined) data.definition = definition;
      if (folder_path) data.folderPath = folder_path;
      const updated = Object.keys(data);
      if (!updated.length) throw new XrayToolError("Provide precondition_type, definition and/or folder_path.");

      const issueId = await resolveIssueId(client, "precondition", precondition_key, { signal });
      await client.graphql(
        `mutation ($issueId: String!, $data: UpdatePreconditionInput) {
          updatePrecondition(issueId: $issueId, data: $data) { issueId }
        }`,
        { issueId, data },
        { signal },
      );
      return toolResult(`Precondition **${precondition_key}** updated (${updated.join(", ")}).`, {
        key: precondition_key,
        updated,
      });
    },
  );

  server.registerTool(
    "add_preconditions_to_test",
    {
      title: "Add preconditions to test",
      description: "Link existing preconditions to a test",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key"),
        precondition_keys: listInput("Precondition issue keys to link"),
      }),
      outputSchema: addMembersOutput,
      annotations: ANNOTATIONS.additiveIdempotent,
    },
    async ({ test_key, precondition_keys }, ctx) => {
      const result = await addMembers(
        client,
        { kind: "test", key: test_key },
        { kind: "precondition", keys: precondition_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          addPreconditionsToTest(issueId: $issueId, preconditionIssueIds: $ids) { added: addedPreconditions warning }
        }`,
        "addPreconditionsToTest",
        { signal: ctx.mcpReq.signal },
      );
      const md = membershipMarkdown(
        "Added",
        result.addedIssueIds.length,
        "precondition",
        "to",
        `test ${test_key}`,
        result.notFoundKeys,
      );
      return toolResult(withWarnings(md, result.warnings), result);
    },
  );

  server.registerTool(
    "remove_preconditions_from_test",
    {
      title: "Remove preconditions from test",
      description: "Unlink preconditions from a test (the preconditions themselves are not changed)",
      inputSchema: z.object({
        test_key: z.string().describe("Test issue key"),
        precondition_keys: listInput("Precondition issue keys to unlink"),
      }),
      outputSchema: removeMembersOutput,
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ test_key, precondition_keys }, ctx) => {
      const result = await removeMembers(
        client,
        { kind: "test", key: test_key },
        { kind: "precondition", keys: precondition_keys },
        `mutation ($issueId: String!, $ids: [String]!) {
          removePreconditionsFromTest(issueId: $issueId, preconditionIssueIds: $ids)
        }`,
        { signal: ctx.mcpReq.signal },
      );
      return toolResult(
        membershipMarkdown(
          "Removed",
          result.removedKeys.length,
          "precondition",
          "from",
          `test ${test_key}`,
          result.notFoundKeys,
        ),
        result,
      );
    },
  );
}
