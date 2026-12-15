import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { XrayCloudClient } from "../client.js";
import { ANNOTATIONS, listInput, toList, toolResult, withWarnings, XrayToolError } from "../helpers.js";
import { resolveIssueIds, resolveProjectId } from "../lookups.js";

const folderSchema = z.object({
  name: z.string(),
  path: z.string(),
  testsCount: z.number().nullable(),
  preconditionsCount: z.number().nullable(),
});

type FolderNode = { name?: unknown; path?: unknown; testsCount?: unknown; preconditionsCount?: unknown };

function toFolder(f: FolderNode) {
  return {
    name: typeof f.name === "string" ? f.name : "",
    path: typeof f.path === "string" ? f.path : "",
    testsCount: typeof f.testsCount === "number" ? f.testsCount : null,
    preconditionsCount: typeof f.preconditionsCount === "number" ? f.preconditionsCount : null,
  };
}

const ACTION_RESULT = `folder { name path testsCount preconditionsCount } warnings`;

export function registerFolderTools(server: McpServer, client: XrayCloudClient) {
  server.registerTool(
    "get_folder",
    {
      title: "Get test repository folder",
      description:
        'Show a folder of a project\'s Xray test repository: its counts and direct subfolders. Use path "/" for the root. List the tests in a folder with list_tests folder_path.',
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        path: z.string().default("/").describe('Folder path, e.g. "/" or "/Payments/Refunds"'),
      }),
      outputSchema: folderSchema.extend({ subfolders: z.array(folderSchema) }),
      annotations: ANNOTATIONS.readOnly,
    },
    async ({ project_key, path }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const projectId = await resolveProjectId(client, project_key, { signal });
      const data = await client.graphql<{
        getFolder: (FolderNode & { folders: unknown }) | null;
      }>(
        `query ($projectId: String, $path: String!) {
          getFolder(projectId: $projectId, path: $path) { name path testsCount preconditionsCount folders }
        }`,
        { projectId, path },
        { signal },
      );
      if (!data.getFolder) throw new XrayToolError(`Folder ${path} not found in project ${project_key}.`);
      const folder = toFolder(data.getFolder);
      const subfolders = (Array.isArray(data.getFolder.folders) ? (data.getFolder.folders as FolderNode[]) : []).map(
        toFolder,
      );

      let md = `# ${folder.path || "/"}\n\n- Tests: ${folder.testsCount ?? "?"}\n- Preconditions: ${folder.preconditionsCount ?? "?"}\n`;
      md += `\n## Subfolders (${subfolders.length})\n`;
      md += subfolders.length
        ? subfolders.map((f) => `- ${f.path} (${f.testsCount ?? "?"} tests)`).join("\n")
        : "_None._";
      return toolResult(md, { ...folder, subfolders });
    },
  );

  server.registerTool(
    "create_folder",
    {
      title: "Create test repository folder",
      description: "Create a folder in a project's Xray test repository, optionally moving tests into it",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        path: z.string().describe('Full path of the new folder, e.g. "/Payments/Refunds"'),
        test_keys: listInput("Tests to move into the new folder").optional(),
      }),
      outputSchema: z.object({
        folder: folderSchema,
        notFoundKeys: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.additive,
    },
    async ({ project_key, path, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const projectId = await resolveProjectId(client, project_key, { signal });
      const keys = toList(test_keys);
      const tests = keys.length
        ? await resolveIssueIds(client, "test", keys, { signal })
        : { issueIds: [], missing: [] };
      const data = await client.graphql<{
        createFolder: { folder: FolderNode | null; warnings: string[] | null };
      }>(
        `mutation ($projectId: String, $path: String!, $testIssueIds: [String]) {
          createFolder(projectId: $projectId, path: $path, testIssueIds: $testIssueIds) { ${ACTION_RESULT} }
        }`,
        { projectId, path, testIssueIds: tests.issueIds.length ? tests.issueIds : undefined },
        { signal },
      );
      const folder = toFolder(data.createFolder.folder ?? { path });
      const warnings = data.createFolder.warnings ?? [];
      let md = `Folder created: **${folder.path || path}**`;
      if (tests.issueIds.length) md += ` (with ${tests.issueIds.length} test(s))`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), { folder, notFoundKeys: tests.missing, warnings });
    },
  );

  server.registerTool(
    "move_tests_to_folder",
    {
      title: "Move tests to folder",
      description: "Move tests into a folder of the project's Xray test repository (a test lives in one folder)",
      inputSchema: z.object({
        project_key: z.string().describe("Jira project key"),
        path: z.string().describe('Destination folder path, e.g. "/Payments"'),
        test_keys: listInput("Tests to move"),
      }),
      outputSchema: z.object({
        folder: folderSchema,
        notFoundKeys: z.array(z.string()),
        warnings: z.array(z.string()),
      }),
      annotations: ANNOTATIONS.overwrite,
    },
    async ({ project_key, path, test_keys }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const projectId = await resolveProjectId(client, project_key, { signal });
      const tests = await resolveIssueIds(client, "test", toList(test_keys), { signal });
      const data = await client.graphql<{
        addTestsToFolder: { folder: FolderNode | null; warnings: string[] | null };
      }>(
        `mutation ($projectId: String, $path: String!, $testIssueIds: [String]!) {
          addTestsToFolder(projectId: $projectId, path: $path, testIssueIds: $testIssueIds) { ${ACTION_RESULT} }
        }`,
        { projectId, path, testIssueIds: tests.issueIds },
        { signal },
      );
      const folder = toFolder(data.addTestsToFolder.folder ?? { path });
      const warnings = data.addTestsToFolder.warnings ?? [];
      let md = `Moved ${tests.issueIds.length} test(s) to **${folder.path || path}**.`;
      if (tests.missing.length) md += `\n\nNot found: ${tests.missing.join(", ")}`;
      return toolResult(withWarnings(md, warnings), { folder, notFoundKeys: tests.missing, warnings });
    },
  );
}
