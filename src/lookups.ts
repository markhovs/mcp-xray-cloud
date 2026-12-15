import type { RequestOptions, XrayCloudClient } from "./client.js";
import { jqlKeyIn, jqlQuote, XrayToolError } from "./helpers.js";

/** Xray issue kinds, mapped to their GraphQL list query and a human label. */
const KINDS = {
  test: { query: "getTests", label: "Test" },
  testPlan: { query: "getTestPlans", label: "Test plan" },
  testSet: { query: "getTestSets", label: "Test set" },
  testExecution: { query: "getTestExecutions", label: "Test execution" },
} as const;

export type IssueKind = keyof typeof KINDS;

/** Resolve one issue key to its Xray issueId; throws XrayToolError if it does not exist. */
export async function resolveIssueId(
  client: XrayCloudClient,
  kind: IssueKind,
  key: string,
  opts?: RequestOptions,
): Promise<string> {
  const { query, label } = KINDS[kind];
  const data = await client.graphql<Record<string, { results: Array<{ issueId: string }> }>>(
    `query ($jql: String!) { ${query}(jql: $jql, limit: 1) { results { issueId } } }`,
    { jql: `key = ${jqlQuote(key)}` },
    opts,
  );
  const issueId = data[query]?.results[0]?.issueId;
  if (!issueId) throw new XrayToolError(`${label} ${key} not found.`);
  return issueId;
}

export interface ResolvedTests {
  /** issueIds of the tests that exist, in Xray's order. */
  issueIds: string[];
  /** Requested keys that were not found. */
  missing: string[];
}

/** Resolve test keys to issueIds; throws XrayToolError if none of them exist. */
export async function resolveTestIds(
  client: XrayCloudClient,
  keys: readonly string[],
  opts?: RequestOptions,
): Promise<ResolvedTests> {
  const data = await client.graphql<{
    getTests: { results: Array<{ issueId: string; jira: { key: string } }> };
  }>(
    `query ($jql: String!, $limit: Int!) {
      getTests(jql: $jql, limit: $limit) { results { issueId jira(fields: ["key"]) } }
    }`,
    { jql: jqlKeyIn(keys), limit: keys.length },
    opts,
  );
  const results = data.getTests.results;
  if (!results.length) throw new XrayToolError(`None of the tests were found: ${keys.join(", ")}`);
  const found = new Set(results.map((t) => t.jira?.key?.toUpperCase()));
  return {
    issueIds: results.map((t) => t.issueId),
    missing: keys.filter((k) => !found.has(k.toUpperCase())),
  };
}
