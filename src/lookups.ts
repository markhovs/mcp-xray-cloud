import { setTimeout as sleep } from "node:timers/promises";
import type { RequestOptions, XrayCloudClient } from "./client.js";
import { jqlKeyIn, jqlQuote, XrayToolError } from "./helpers.js";

/**
 * Delays between retries of a key lookup that found nothing. Jira's search index lags a few
 * seconds behind issue creation, so a test created a moment ago is briefly "not found" by JQL.
 * Override with XRAY_LOOKUP_RETRY_DELAYS_MS (comma-separated ms; empty or "0" disables retries).
 */
function lookupRetryDelays(): number[] {
  const raw = process.env.XRAY_LOOKUP_RETRY_DELAYS_MS;
  if (raw === undefined) return [500, 1000, 2000, 4000];
  return raw
    .split(",")
    .map((v) => Number(v.trim()))
    .filter((v) => Number.isFinite(v) && v > 0);
}

/**
 * Run a lookup until it yields a value, retrying with backoff while it returns undefined
 * (to ride out Jira search-index lag). Returns undefined if it never finds anything.
 */
export async function untilIndexed<T>(
  lookup: () => Promise<T | undefined>,
  opts?: RequestOptions,
): Promise<T | undefined> {
  const first = await lookup();
  if (first !== undefined) return first;
  for (const delay of lookupRetryDelays()) {
    await sleep(delay, undefined, opts?.signal ? { signal: opts.signal } : undefined);
    const found = await lookup();
    if (found !== undefined) return found;
  }
  return undefined;
}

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
  const issueId = await untilIndexed(async () => {
    const data = await client.graphql<Record<string, { results: Array<{ issueId: string }> }>>(
      `query ($jql: String!) { ${query}(jql: $jql, limit: 1) { results { issueId } } }`,
      { jql: `key = ${jqlQuote(key)}` },
      opts,
    );
    return data[query]?.results[0]?.issueId;
  }, opts);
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
  type Found = Array<{ issueId: string; jira: { key: string } }>;
  const fetchTests = async (): Promise<Found> => {
    const data = await client.graphql<{ getTests: { results: Found } }>(
      `query ($jql: String!, $limit: Int!) {
        getTests(jql: $jql, limit: $limit) { results { issueId jira(fields: ["key"]) } }
      }`,
      { jql: jqlKeyIn(keys), limit: keys.length },
      opts,
    );
    return data.getTests.results;
  };
  const missingFrom = (results: Found) => {
    const found = new Set(results.map((t) => t.jira?.key?.toUpperCase()));
    return keys.filter((k) => !found.has(k.toUpperCase()));
  };

  // Retry while some keys are missing (index lag); settle for the last answer afterwards.
  let results = await fetchTests();
  for (const delay of lookupRetryDelays()) {
    if (!missingFrom(results).length) break;
    await sleep(delay, undefined, opts?.signal ? { signal: opts.signal } : undefined);
    results = await fetchTests();
  }
  if (!results.length) throw new XrayToolError(`None of the tests were found: ${keys.join(", ")}`);
  return { issueIds: results.map((t) => t.issueId), missing: missingFrom(results) };
}

export type TestTypeKind = "Steps" | "Gherkin" | "Unstructured";

export interface TestType {
  id: string;
  name: string;
  kind: TestTypeKind;
}

/** The test types configured for a project (tenants rename and add types freely). */
export async function getProjectTestTypes(
  client: XrayCloudClient,
  projectKey: string,
  opts?: RequestOptions,
): Promise<{ types: TestType[]; defaultType: TestType | null }> {
  const data = await client.graphql<{
    getProjectSettings: {
      testTypeSettings: { testTypes: TestType[]; defaultTestTypeId: string | null } | null;
    } | null;
  }>(
    `query ($project: String) {
      getProjectSettings(projectIdOrKey: $project) {
        testTypeSettings { testTypes { id name kind } defaultTestTypeId }
      }
    }`,
    { project: projectKey },
    opts,
  );
  const settings = data.getProjectSettings?.testTypeSettings;
  const types = settings?.testTypes ?? [];
  if (!types.length) throw new XrayToolError(`No Xray test types found for project ${projectKey}.`);
  return { types, defaultType: types.find((t) => t.id === settings?.defaultTestTypeId) ?? null };
}

/** Xray's out-of-the-box type names, mapped to the kind they stand for. */
const LEGACY_TYPE_KINDS: Record<string, TestTypeKind> = {
  manual: "Steps",
  cucumber: "Gherkin",
  generic: "Unstructured",
};

/**
 * Pick a project test type by name (case-insensitive). Omitted → the project's default type.
 * The stock names Manual/Cucumber/Generic still work on tenants that renamed them: they resolve
 * to the default type if it has the matching kind, else the first type of that kind.
 */
export function pickTestType(
  types: readonly TestType[],
  defaultType: TestType | null,
  requested: string | undefined,
): TestType {
  if (!requested) {
    const fallback = defaultType ?? types[0];
    if (!fallback) throw new XrayToolError("The project has no test types configured.");
    return fallback;
  }
  const byName = types.find((t) => t.name.toLowerCase() === requested.trim().toLowerCase());
  if (byName) return byName;
  const kind = LEGACY_TYPE_KINDS[requested.trim().toLowerCase()];
  if (kind) {
    const byKind = defaultType?.kind === kind ? defaultType : types.find((t) => t.kind === kind);
    if (byKind) return byKind;
  }
  throw new XrayToolError(
    `Test type "${requested}" does not exist in this project. Available: ${types.map((t) => `${t.name} (${t.kind})`).join(", ")}.`,
  );
}
