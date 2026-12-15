import * as z from "zod/v4";
import type { RequestOptions, XrayCloudClient } from "../client.js";
import { jqlQuote, pageInfo, pagingOutput, str, strOrNull, toList, XrayToolError } from "../helpers.js";
import { type IssueKind, KINDS, resolveIssueId, resolveIssueIds } from "../lookups.js";

/** One Jira issue as listed by the list_* tools. */
export const issueSummarySchema = z.object({
  key: z.string(),
  issueId: z.string(),
  summary: z.string(),
  status: z.string().nullable(),
});

export function issueSummary(i: { issueId: string; jira: { key: unknown; summary: unknown; status?: unknown } }) {
  return {
    key: str(i.jira.key),
    issueId: i.issueId,
    summary: str(i.jira.summary),
    status: strOrNull(i.jira.status),
  };
}

/** Output of list_test_plans / list_test_sets / list_test_executions / list_preconditions. */
export function issueListOutput<K extends string>(field: K) {
  return z.object({
    ...pagingOutput,
    [field]: z.array(issueSummarySchema),
  } as typeof pagingOutput & Record<K, z.ZodArray<typeof issueSummarySchema>>);
}

/** Output of the "add X to Y" tools. */
export const addMembersOutput = z.object({
  key: z.string().describe("The plan/set/execution/test that was changed"),
  addedIssueIds: z.array(z.string()).describe("issueIds Xray reports as newly added"),
  notFoundKeys: z.array(z.string()).describe("Requested keys that do not exist"),
  warnings: z.array(z.string()),
});

/** Output of the "remove X from Y" tools. */
export const removeMembersOutput = z.object({
  key: z.string().describe("The plan/set/execution/test that was changed"),
  removedKeys: z.array(z.string()).describe("Keys that were removed"),
  notFoundKeys: z.array(z.string()).describe("Requested keys that do not exist"),
});

/**
 * Build the JQL for a list tool: an optional project, an optional issue type, and optional
 * extra JQL. At least one of project or extra JQL is required.
 */
export function listJql(projectKey: string | undefined, extraJql: string | undefined, issueType?: string): string {
  if (!projectKey && !extraJql) throw new XrayToolError("Provide project_key or jql.");
  const clauses: string[] = [];
  if (projectKey) clauses.push(`project = ${jqlQuote(projectKey)}`);
  if (issueType && projectKey) clauses.push(`issuetype = ${jqlQuote(issueType)}`);
  if (extraJql) clauses.push(projectKey ? `(${extraJql})` : extraJql);
  return clauses.join(" AND ");
}

/** List issues of one kind by JQL, one page at a time. */
export async function listIssues(
  client: XrayCloudClient,
  kind: IssueKind,
  jql: string,
  limit: number,
  start: number,
  opts?: RequestOptions,
) {
  const { query } = KINDS[kind];
  const data = await client.graphql<
    Record<
      string,
      { total: number; results: Array<{ issueId: string; jira: { key: string; summary: string; status: unknown } }> }
    >
  >(
    `query ($jql: String, $limit: Int!, $start: Int) {
      ${query}(jql: $jql, limit: $limit, start: $start) {
        total
        results { issueId jira(fields: ["key", "summary", "status"]) }
      }
    }`,
    { jql, limit, start },
    opts,
  );
  const page = data[query] ?? { total: 0, results: [] };
  const items = page.results.map(issueSummary);
  return { ...pageInfo(page.total, start, items.length), items };
}

/**
 * Run an "add members" mutation: resolve the container and the member keys, then call
 * `mutation` with `$issueId` (container) and `$ids` (members). The mutation must select
 * `added: <field>` and `warning`.
 */
export async function addMembers(
  client: XrayCloudClient,
  container: { kind: IssueKind; key: string },
  members: { kind: IssueKind; keys: string | readonly string[] },
  mutation: string,
  resultField: string,
  opts?: RequestOptions,
) {
  const keys = toList(members.keys);
  const containerId = await resolveIssueId(client, container.kind, container.key, opts);
  const { issueIds, missing } = await resolveIssueIds(client, members.kind, keys, opts);
  const data = await client.graphql<Record<string, { added: string[] | null; warning: string | null } | null>>(
    mutation,
    { issueId: containerId, ids: issueIds },
    opts,
  );
  const result = data[resultField];
  return {
    key: container.key,
    addedIssueIds: result?.added ?? [],
    notFoundKeys: missing,
    warnings: [result?.warning].filter((w): w is string => !!w),
  };
}

/**
 * Run a "remove members" mutation (returns a plain string in Xray): resolve the container and the
 * member keys, then call `mutation` with `$issueId` (container) and `$ids` (members).
 */
export async function removeMembers(
  client: XrayCloudClient,
  container: { kind: IssueKind; key: string },
  members: { kind: IssueKind; keys: string | readonly string[] },
  mutation: string,
  opts?: RequestOptions,
) {
  const keys = toList(members.keys);
  const containerId = await resolveIssueId(client, container.kind, container.key, opts);
  const { issueIds, missing } = await resolveIssueIds(client, members.kind, keys, opts);
  await client.graphql(mutation, { issueId: containerId, ids: issueIds }, opts);
  const missingSet = new Set(missing.map((k) => k.toUpperCase()));
  return {
    key: container.key,
    removedKeys: keys.filter((k) => !missingSet.has(k.toUpperCase())),
    notFoundKeys: missing,
  };
}

/** Markdown for an add/remove result. */
export function membershipMarkdown(
  verb: "Added" | "Removed",
  count: number,
  what: string,
  preposition: "to" | "from",
  target: string,
  notFound: readonly string[],
): string {
  let md = `${verb} ${count} ${what}(s) ${preposition} **${target}**.`;
  if (notFound.length) md += `\n\nNot found: ${notFound.join(", ")}`;
  return md;
}

/** Create-issue payload: Jira fields wrapped as Xray expects (`{ fields: {...} }`). */
export function jiraFields(projectKey: string, summary: string, description?: string, labels?: string | string[]) {
  const fields: Record<string, unknown> = { summary, project: { key: projectKey } };
  if (description) fields.description = description;
  const labelList = toList(labels);
  if (labelList.length) fields.labels = labelList;
  return { fields };
}
