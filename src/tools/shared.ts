import * as z from "zod/v4";
import { str, strOrNull } from "../helpers.js";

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

/** Output of list_test_plans / list_test_sets / list_test_executions. */
export function issueListOutput<K extends string>(field: K) {
  return z.object({
    total: z.number().describe("Total matching issues (may exceed the returned page)"),
    [field]: z.array(issueSummarySchema),
  } as { total: z.ZodNumber } & Record<K, z.ZodArray<typeof issueSummarySchema>>);
}

/** Output of get_test_plan / get_test_set. */
export const issueWithTestsOutput = z.object({
  key: z.string(),
  issueId: z.string(),
  summary: z.string(),
  status: z.string().nullable(),
  assignee: z.string().nullable(),
  description: z.string().nullable(),
  totalTests: z.number().describe("Total associated tests (only the first 100 are listed)"),
  tests: z.array(issueSummarySchema),
});

/** Output of add_tests_to_test_plan / _set / _execution. */
export const addTestsOutput = z.object({
  key: z.string().describe("The plan/set/execution the tests were added to"),
  addedTestIssueIds: z.array(z.string()).describe("issueIds Xray reports as newly added"),
  notFoundKeys: z.array(z.string()).describe("Requested test keys that do not exist"),
  warnings: z.array(z.string()),
});
