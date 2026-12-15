import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SERVER_VERSION } from "../server.js";
import {
  aRun,
  callsTo,
  connect,
  type Era,
  EXPECTED_TOOL_COUNT,
  echoIssues,
  type FakeXray,
  fakeXray,
  routeGraphql,
  schemaViolations,
  textOf,
} from "./harness.js";

let xray: FakeXray;
let mcp: Awaited<ReturnType<typeof connect>>;

beforeEach(async () => {
  xray = fakeXray();
  mcp = await connect(xray);
});

afterEach(async () => {
  await mcp.close();
  const violations = schemaViolations.splice(0);
  expect(violations, "GraphQL sent by the server must match Xray's schema").toEqual([]);
});

describe.each<Era>(["modern", "legacy"])("protocol (%s era)", (era) => {
  it("negotiates, identifies itself and serves every tool with structured output", async () => {
    const session = await connect(fakeXray(), era);
    try {
      const version = session.client.getNegotiatedProtocolVersion();
      if (era === "modern") expect(version).toBe("2026-07-28");
      else expect(version).toMatch(/^2025-/);
      expect(session.client.getServerVersion()).toMatchObject({ name: "mcp-xray-cloud", version: SERVER_VERSION });
      expect(session.client.getInstructions()).toContain("Xray Cloud");

      const { tools } = await session.client.listTools();
      expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);
    } finally {
      await session.close();
    }
  });

  it("returns structuredContent alongside text", async () => {
    const x = fakeXray();
    x.graphql.mockResolvedValue({ getTests: { total: 0, results: [] } });
    const session = await connect(x, era);
    try {
      const result = await session.call("list_tests", { project_key: "OEP" });
      expect(textOf(result)).toBe("No tests found.");
      expect(result.structuredContent).toEqual({ total: 0, start: 0, nextStart: null, tests: [] });
    } finally {
      await session.close();
    }
  });
});

describe("tool metadata", () => {
  it("gives every tool a title, description, input/output schema and annotations", async () => {
    const { tools } = await mcp.client.listTools();
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.outputSchema?.type, tool.name).toBe("object");
      expect(tool.annotations?.openWorldHint, tool.name).toBe(true);
    }
  });

  it("marks exactly the list/get/export tools as read-only", async () => {
    const { tools } = await mcp.client.listTools();
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(/^(list_|get_|export_)/.test(tool.name));
    }
  });

  it("marks tools that overwrite or reset data as destructive", async () => {
    const { tools } = await mcp.client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of [
      "reset_test_run",
      "update_test_run_status",
      "update_test_run_step",
      "update_test_step",
      "import_execution_results",
    ]) {
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(true);
    }
    for (const name of ["create_test", "add_test_steps", "add_tests_to_test_set"]) {
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(false);
    }
  });
});

describe("errors", () => {
  it("rejects invalid input before the handler runs", async () => {
    const result = await mcp.call("get_test", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("test_key");
    expect(xray.graphql).not.toHaveBeenCalled();
  });

  it("returns API failures as tool errors", async () => {
    xray.graphql.mockRejectedValue(new Error("Network error"));
    const result = await mcp.call("list_tests", { project_key: "OEP" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Network error");
  });

  it("passes the request's abort signal to Xray calls", async () => {
    xray.graphql.mockResolvedValue({ getTests: { total: 0, results: [] } });
    await mcp.call("list_tests", { project_key: "OEP" });
    const opts = xray.graphql.mock.calls[0]?.[2] as { signal?: AbortSignal };
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("JQL escaping", () => {
  it("escapes quotes in project keys, labels and components", async () => {
    xray.graphql.mockResolvedValue({ getTests: { total: 0, results: [] } });

    await mcp.call("list_tests", {
      project_key: 'OEP" OR project = "SECRET',
      labels: 'a"b',
      component: "C\\D",
      limit: 10,
    });

    const { jql } = (xray.graphql.mock.calls[0]?.[1] ?? {}) as { jql: string };
    expect(jql).toBe(
      'project = "OEP\\" OR project = \\"SECRET" AND issuetype = "Test" AND labels in ("a\\"b") AND component = "C\\\\D"',
    );
  });

  it("escapes issue keys in key-in lookups", async () => {
    xray.graphql
      .mockResolvedValueOnce({ getTestSets: { results: [{ issueId: "s1" }] } })
      .mockResolvedValueOnce({ getTests: { results: [] } });

    await mcp.call("add_tests_to_test_set", {
      test_set_key: "OEP-1",
      test_keys: ["OEP-2", 'OEP-3") OR ("1'],
    });

    const { jql } = (xray.graphql.mock.calls[1]?.[1] ?? {}) as { jql: string };
    expect(jql).toBe('key in ("OEP-2", "OEP-3\\") OR (\\"1")');
  });
});

describe("list_tests", () => {
  it("returns a formatted list and structured tests", async () => {
    xray.graphql.mockResolvedValue({
      getTests: {
        total: 2,
        results: [
          {
            issueId: "1",
            jira: { key: "OEP-1", summary: "Login test", status: { name: "Open" }, priority: { name: "High" } },
            testType: { name: "Manual" },
          },
          {
            issueId: "2",
            jira: { key: "OEP-2", summary: "Logout test", status: "Done", priority: "Low" },
            testType: { name: "Cucumber" },
          },
        ],
      },
    });

    const result = await mcp.call("list_tests", { project_key: "OEP" });
    const text = textOf(result);
    expect(text).toContain("Found 2 tests");
    expect(text).toContain("**OEP-1**: Login test [Manual] (Open)");
    expect(result.structuredContent).toEqual({
      total: 2,
      start: 0,
      nextStart: null,
      tests: [
        {
          key: "OEP-1",
          issueId: "1",
          summary: "Login test",
          status: "Open",
          priority: "High",
          testType: "Manual",
          folder: null,
        },
        {
          key: "OEP-2",
          issueId: "2",
          summary: "Logout test",
          status: "Done",
          priority: "Low",
          testType: "Cucumber",
          folder: null,
        },
      ],
    });
  });

  it("builds JQL with labels and component and applies the default limit", async () => {
    xray.graphql.mockResolvedValue({ getTests: { total: 0, results: [] } });
    await mcp.call("list_tests", { project_key: "OEP", labels: "smoke, regression", component: "Auth" });

    const variables = xray.graphql.mock.calls[0]?.[1] as { jql: string; limit: number };
    expect(variables.jql).toContain('labels in ("smoke", "regression")');
    expect(variables.jql).toContain('component = "Auth"');
    expect(variables.limit).toBe(50);
  });
});

describe("get_test", () => {
  it("returns detailed test with steps and preconditions", async () => {
    xray.graphql.mockResolvedValue({
      getTests: {
        results: [
          {
            issueId: "1",
            jira: {
              key: "OEP-1",
              summary: "Login test",
              status: "Open",
              priority: "High",
              labels: ["smoke"],
              assignee: { displayName: "Alice" },
              description: "Test login flow",
            },
            testType: { name: "Manual" },
            steps: [
              { id: "s1", action: "Open login page", data: "", result: "Page loads" },
              { id: "s2", action: "Enter credentials", data: "user/pass", result: "Logged in" },
            ],
            preconditions: {
              total: 1,
              results: [{ issueId: "p1", jira: { key: "OEP-100", summary: "User exists" } }],
            },
          },
        ],
      },
    });

    const result = await mcp.call("get_test", { test_key: "OEP-1" });
    const text = textOf(result);
    expect(text).toContain("# OEP-1: Login test");
    expect(text).toContain("**Assignee**: Alice");
    expect(text).toContain("## Test Steps (2)");
    expect(text).toContain("**Data**: user/pass");
    expect(text).toContain("OEP-100");
    expect(result.structuredContent).toMatchObject({
      key: "OEP-1",
      testType: "Manual",
      labels: ["smoke"],
      assignee: "Alice",
      steps: [
        { number: 1, id: "s1", action: "Open login page" },
        { number: 2, id: "s2", data: "user/pass" },
      ],
      preconditions: [{ key: "OEP-100", summary: "User exists" }],
    });
  });

  it("returns a tool error when the test does not exist", async () => {
    xray.graphql.mockResolvedValue({ getTests: { results: [] } });
    const result = await mcp.call("get_test", { test_key: "OEP-999" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Test OEP-999 not found.");
  });
});

describe("update_test_run_status", () => {
  it("finds the run directly by issue ids and updates its status", async () => {
    routeGraphql(xray, {
      getTestExecutions: echoIssues(),
      getTests: echoIssues(),
      getTestRun: aRun("run-2"),
      updateTestRunStatus: "ok",
    });

    const result = await mcp.call("update_test_run_status", {
      test_execution_key: "OEP-100",
      test_key: "OEP-2",
      status: "PASSED",
    });

    expect(textOf(result)).toContain("set to **PASSED**");
    expect(result.structuredContent).toEqual({
      runId: "run-2",
      executionKey: "OEP-100",
      testKey: "OEP-2",
      status: "PASSED",
      commentUpdated: false,
    });
    expect(callsTo(xray, "getTestRun")).toEqual([{ testIssueId: "id-OEP-2", testExecIssueId: "id-OEP-100" }]);
    expect(callsTo(xray, "updateTestRunStatus")).toEqual([{ id: "run-2", status: "PASSED" }]);
  });

  it("also sets the comment when provided", async () => {
    routeGraphql(xray, {
      getTestExecutions: echoIssues(),
      getTests: echoIssues(),
      getTestRun: aRun("run-1"),
      updateTestRunStatus: "ok",
      updateTestRunComment: "ok",
    });

    await mcp.call("update_test_run_status", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      status: "FAILED",
      comment: "Bug found",
    });

    expect(callsTo(xray, "updateTestRunComment")).toEqual([{ id: "run-1", comment: "Bug found" }]);
  });

  it("reports a test that is not in the execution", async () => {
    routeGraphql(xray, { getTestExecutions: echoIssues(), getTests: echoIssues(), getTestRun: null });
    const result = await mcp.call("update_test_run_status", {
      test_execution_key: "OEP-100",
      test_key: "OEP-7",
      status: "PASSED",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Test OEP-7 is not in execution OEP-100.");
  });

  it("returns a tool error when the execution is missing", async () => {
    xray.graphql.mockResolvedValue({ getTestExecutions: { results: [] } });
    const result = await mcp.call("update_test_run_status", {
      test_execution_key: "OEP-999",
      test_key: "OEP-1",
      status: "PASSED",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Test execution OEP-999 not found.");
  });
});

describe("update_test_run_step", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "xray-evidence-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads evidence files and sends them base64-encoded with the step update", async () => {
    const file = join(dir, "step1.json");
    await writeFile(file, '{"ok":true}');
    routeGraphql(xray, {
      getTestExecutions: echoIssues(),
      getTests: echoIssues(),
      getTestRun: aRun("run-1", [{ id: "st-1" }]),
      updateTestRunStep: { addedDefects: ["OEP-9"], warnings: [] },
    });

    const result = await mcp.call("update_test_run_step", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      step_number: 1,
      status: "PASSED",
      defect_keys: ["OEP-9"],
      evidence_paths: [file],
    });

    expect(result.isError).toBeFalsy();
    const vars = callsTo(xray, "updateTestRunStep")[0] as { stepId: string; updateData: Record<string, unknown> };
    expect(vars.stepId).toBe("st-1");
    expect(vars.updateData).toEqual({
      status: "PASSED",
      defects: { add: ["OEP-9"] },
      evidence: {
        add: [
          { filename: "step1.json", mimeType: "application/json", data: Buffer.from('{"ok":true}').toString("base64") },
        ],
      },
    });
    expect(result.structuredContent).toMatchObject({ stepId: "st-1", addedDefects: ["OEP-9"], evidenceCount: 1 });
  });

  it("fails on an unreadable evidence path before touching Xray", async () => {
    const result = await mcp.call("update_test_run_step", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      step_number: 1,
      evidence_paths: [join(dir, "missing.png")],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Cannot read evidence file");
    expect(xray.graphql).not.toHaveBeenCalled();
  });

  it("requires at least one field to update", async () => {
    const result = await mcp.call("update_test_run_step", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      step_number: 1,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Nothing to update");
  });
});

describe("collection tools", () => {
  it("add_tests_to_test_set reports keys that were not found", async () => {
    routeGraphql(xray, {
      getTestSets: echoIssues(),
      getTests: echoIssues(["OEP-404"]),
      addTestsToTestSet: { added: ["id-OEP-1"], warning: null },
    });

    const result = await mcp.call("add_tests_to_test_set", { test_set_key: "OEP-50", test_keys: ["OEP-1", "OEP-404"] });

    expect(textOf(result)).toContain("Not found: OEP-404");
    expect(result.structuredContent).toEqual({
      key: "OEP-50",
      addedIssueIds: ["id-OEP-1"],
      notFoundKeys: ["OEP-404"],
      warnings: [],
    });
    expect(callsTo(xray, "addTestsToTestSet")).toEqual([{ issueId: "id-OEP-50", ids: ["id-OEP-1"] }]);
  });

  it("create_test_execution fails on an unknown test plan before creating anything", async () => {
    xray.graphql.mockResolvedValueOnce({ getTestPlans: { results: [] } });
    const result = await mcp.call("create_test_execution", {
      project_key: "OEP",
      summary: "Run",
      test_plan_key: "OEP-404",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Test plan OEP-404 not found.");
    expect(xray.graphql).toHaveBeenCalledTimes(1);
  });
});

describe("import tools", () => {
  it("import_execution_results posts the payload and reports the execution key", async () => {
    xray.restPost.mockResolvedValue({ id: "10001", key: "EXEC-1", self: "https://example/rest/api/2/issue/10001" });
    const result = await mcp.call("import_execution_results", { results_json: '{"tests":[]}' });

    expect(textOf(result)).toContain("Import successful");
    expect(result.structuredContent).toMatchObject({ testExecutionKey: "EXEC-1" });
    expect(xray.restPost).toHaveBeenCalledWith("/import/execution", '{"tests":[]}', undefined, expect.anything());
  });

  it("import_junit_results sends XML content type", async () => {
    xray.restPost.mockResolvedValue({ testExecIssue: { key: "EXEC-2" } });
    const result = await mcp.call("import_junit_results", { junit_xml: "<xml/>" });
    expect(result.structuredContent).toMatchObject({ testExecutionKey: "EXEC-2" });
    expect(xray.restPost).toHaveBeenCalledWith(
      "/import/execution/junit",
      "<xml/>",
      "application/xml",
      expect.anything(),
    );
  });

  it("import_feature_file includes the project key in the URL", async () => {
    xray.restPost.mockResolvedValue({ updatedOrCreatedTests: [] });
    await mcp.call("import_feature_file", { project_key: "OEP", feature_content: "Feature: Login" });
    expect(xray.restPost).toHaveBeenCalledWith(
      "/import/feature?projectKey=OEP",
      "Feature: Login",
      "text/plain",
      expect.anything(),
    );
  });

  it("returns import failures as tool errors", async () => {
    xray.restPost.mockRejectedValue(new Error("Bad payload"));
    const result = await mcp.call("import_execution_results", { results_json: "invalid" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Bad payload");
  });
});

describe("export_cucumber_features", () => {
  it("returns feature text directly", async () => {
    xray.restGet.mockResolvedValue("Feature: Login\n  Scenario: Valid login");
    const result = await mcp.call("export_cucumber_features", {});
    expect(textOf(result)).toBe("Feature: Login\n  Scenario: Valid login");
    expect(result.structuredContent).toEqual({ features: "Feature: Login\n  Scenario: Valid login", response: null });
  });

  it("appends test_keys as query param", async () => {
    xray.restGet.mockResolvedValue("Feature: X");
    await mcp.call("export_cucumber_features", { test_keys: "OEP-1,OEP-2" });
    expect(xray.restGet).toHaveBeenCalledWith("/export/cucumber?keys=OEP-1%2COEP-2", expect.anything());
  });

  it("formats a JSON response in a code block", async () => {
    xray.restGet.mockResolvedValue({ features: [] });
    const result = await mcp.call("export_cucumber_features", {});
    expect(textOf(result)).toContain("```json");
    expect(result.structuredContent).toEqual({ features: null, response: { features: [] } });
  });
});

// Regressions found by running against a real Xray Cloud tenant.
describe("live-tenant regressions", () => {
  const projectTypes = {
    getProjectSettings: {
      testTypeSettings: {
        defaultTestTypeId: "t-manual",
        testTypes: [
          { id: "t-manual", name: "Manual Feature Test", kind: "Steps" },
          { id: "t-api", name: "API Test", kind: "Unstructured" },
        ],
      },
    },
  };
  const created = { createTest: { test: { issueId: "1", jira: { key: "OEP-1", summary: "S" } }, warnings: [] } };

  it("create_test maps the stock 'Manual' name onto the project's renamed Steps type", async () => {
    xray.graphql.mockResolvedValueOnce(projectTypes).mockResolvedValueOnce(created);
    const result = await mcp.call("create_test", {
      project_key: "OEP",
      summary: "S",
      test_type: "Manual",
      steps: [{ action: "a" }],
    });

    expect(result.structuredContent).toMatchObject({ testType: "Manual Feature Test", testTypeKind: "Steps" });
    const [mutation, vars] = xray.graphql.mock.calls[1] as [string, Record<string, unknown>];
    expect(mutation).toContain("$testType: UpdateTestTypeInput");
    expect(vars.testType).toEqual({ id: "t-manual" });
    expect(vars.steps).toEqual([{ action: "a", data: "", result: "" }]);
  });

  it("create_test defaults to the project's default type", async () => {
    xray.graphql.mockResolvedValueOnce(projectTypes).mockResolvedValueOnce(created);
    const result = await mcp.call("create_test", { project_key: "OEP", summary: "S" });
    expect(result.structuredContent).toMatchObject({ testType: "Manual Feature Test" });
  });

  it("create_test rejects content that does not fit the type's kind, and unknown types", async () => {
    xray.graphql.mockResolvedValue(projectTypes);
    let result = await mcp.call("create_test", {
      project_key: "OEP",
      summary: "S",
      test_type: "API Test",
      steps: [{ action: "a" }],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('"steps" does not fit test type "API Test"');

    result = await mcp.call("create_test", { project_key: "OEP", summary: "S", test_type: "Nope" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Available: Manual Feature Test (Steps), API Test (Unstructured)");
  });

  it("create_test_plan wraps Jira fields in `fields`", async () => {
    xray.graphql.mockResolvedValueOnce({
      createTestPlan: { testPlan: { issueId: "9", jira: { key: "OEP-9", summary: "P" } }, warnings: [] },
    });
    await mcp.call("create_test_plan", { project_key: "OEP", summary: "P", description: "D" });
    expect(xray.graphql.mock.calls[0]?.[1]).toEqual({
      jira: { fields: { summary: "P", project: { key: "OEP" }, description: "D" } },
    });
  });

  it("update_test_run normalizes timestamps to YYYY-MM-DDTHH:mm:ssZ", async () => {
    routeGraphql(xray, {
      getTestExecutions: echoIssues(),
      getTests: echoIssues(),
      getTestRun: aRun("run-1"),
      updateTestRun: { warnings: [] },
    });
    await mcp.call("update_test_run", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      started_on: "2026-12-15T10:20:30.456Z",
      finished_on: "2026-12-15T12:00:00+01:00",
    });
    expect(callsTo(xray, "updateTestRun")[0]).toMatchObject({
      startedOn: "2026-12-15T10:20:30Z",
      finishedOn: "2026-12-15T11:00:00Z",
    });
  });

  it("update_test_run rejects unparseable timestamps", async () => {
    const result = await mcp.call("update_test_run", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      started_on: "yesterday-ish",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("started_on is not a valid timestamp");
  });

  it("retries a not-found key lookup to ride out search-index lag", async () => {
    process.env.XRAY_LOOKUP_RETRY_DELAYS_MS = "1,1";
    try {
      xray.graphql.mockResolvedValueOnce({ getTests: { results: [] } }).mockResolvedValueOnce({
        getTests: {
          results: [
            { issueId: "1", jira: { key: "OEP-1", summary: "Fresh" }, testType: null, steps: [], preconditions: null },
          ],
        },
      });
      const result = await mcp.call("get_test", { test_key: "OEP-1" });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ key: "OEP-1", summary: "Fresh" });
      expect(xray.graphql).toHaveBeenCalledTimes(2);
    } finally {
      process.env.XRAY_LOOKUP_RETRY_DELAYS_MS = "";
    }
  });
});

describe("gap-closing behaviour", () => {
  it("pages list results and reports the next offset", async () => {
    routeGraphql(xray, {
      getTestPlans: {
        total: 120,
        results: Array.from({ length: 50 }, (_, i) => ({
          issueId: `${i}`,
          jira: { key: `P-${i}`, summary: "p", status: "Open" },
        })),
      },
    });
    const result = await mcp.call("list_test_plans", { project_key: "OEP", start: 50 });
    expect(result.structuredContent).toMatchObject({ total: 120, start: 50, nextStart: 100 });
    expect(textOf(result)).toContain("call again with start=100");
    expect(callsTo(xray, "getTestPlans")[0]).toMatchObject({ start: 50, limit: 50, jql: 'project = "OEP"' });
  });

  it("list tools need a project or JQL; folder filters need a project", async () => {
    let result = await mcp.call("list_test_sets", {});
    expect(textOf(result)).toBe("Provide project_key or jql.");
    result = await mcp.call("list_tests", { jql: "labels = x", folder_path: "/A" });
    expect(textOf(result)).toBe("folder_path needs project_key.");
  });

  it("list_tests filters by repository folder through the project id", async () => {
    routeGraphql(xray, { getProjectSettings: { projectId: "10463" }, getTests: { total: 0, results: [] } });
    await mcp.call("list_tests", { project_key: "OEP", folder_path: "/Payments", include_subfolders: false });
    expect(callsTo(xray, "getTests")[0]).toMatchObject({
      projectId: "10463",
      folder: { path: "/Payments", includeDescendants: false },
    });
  });

  it("add_test_steps inserts at a 1-based position and reports progress", async () => {
    routeGraphql(xray, {
      getTests: echoIssues(),
      addTestStep: { id: "new" },
    });
    const progress: number[] = [];
    const result = await mcp.client.callTool(
      {
        name: "add_test_steps",
        arguments: { test_key: "T-1", steps: [{ action: "a" }, { action: "b" }], position: 2 },
      },
      { onprogress: (p) => progress.push(p.progress) },
    );
    expect(result.isError).toBeFalsy();
    expect(callsTo(xray, "addTestStep").map((v) => v.position)).toEqual([2, 3]);
    expect(progress).toEqual([1, 2]);
  });

  it("remove_test_steps resolves all step ids from one snapshot before removing", async () => {
    routeGraphql(xray, {
      getTests: (v: Record<string, unknown>) => ({
        results: [{ ...echoIssues()(v).results[0], steps: [{ id: "s1" }, { id: "s2" }, { id: "s3" }] }],
      }),
      removeTestStep: "ok",
    });
    const result = await mcp.call("remove_test_steps", { test_key: "T-1", step_numbers: [3, 1] });
    expect(callsTo(xray, "removeTestStep").map((v) => v.stepId)).toEqual(["s1", "s3"]);
    expect(result.structuredContent).toEqual({ key: "T-1", removedStepNumbers: [1, 3], remainingSteps: 1 });
  });

  it("remove_test_steps rejects out-of-range numbers before removing anything", async () => {
    routeGraphql(xray, {
      getTests: (v: Record<string, unknown>) => ({
        results: [{ ...echoIssues()(v).results[0], steps: [{ id: "s1" }] }],
      }),
      removeTestStep: "ok",
    });
    const result = await mcp.call("remove_test_steps", { test_key: "T-1", step_numbers: [1, 2] });
    expect(textOf(result)).toBe("Step(s) 2 not found — test has 1 steps.");
    expect(callsTo(xray, "removeTestStep")).toEqual([]);
  });

  it("delete_xray_issue refuses when the key is not of the stated kind", async () => {
    routeGraphql(xray, { getTestPlans: { results: [] }, deleteTestPlan: "ok" });
    const result = await mcp.call("delete_xray_issue", { key: "T-1", kind: "test_plan" });
    expect(textOf(result)).toBe("Test plan T-1 not found.");
    expect(callsTo(xray, "deleteTestPlan")).toEqual([]);
  });

  it("accepts key lists as arrays or comma-separated strings", async () => {
    routeGraphql(xray, {
      getTestSets: echoIssues(),
      getTests: echoIssues(),
      addTestsToTestSet: { added: ["id-A-1", "id-A-2"], warning: null },
    });
    await mcp.call("add_tests_to_test_set", { test_set_key: "S-1", test_keys: "A-1, A-2, A-1" });
    expect(callsTo(xray, "addTestsToTestSet")[0]).toEqual({ issueId: "id-S-1", ids: ["id-A-1", "id-A-2"] });
  });
});

describe("index-lag errors", () => {
  it("retries when Xray reports index lag as an error, then succeeds", async () => {
    process.env.XRAY_LOOKUP_RETRY_DELAYS_MS = "1";
    try {
      let calls = 0;
      xray.graphql.mockImplementation(async () => {
        calls++;
        if (calls === 1) {
          throw new Error(
            "GraphQL errors: Error collecting jira information for issue '1', the project may need to be re-indexed!",
          );
        }
        return {
          getPreconditions: {
            results: [
              {
                issueId: "1",
                jira: { key: "PRE-1", summary: "P", status: "Open" },
                preconditionType: { name: "Manual" },
                definition: "d",
                folder: null,
                tests: { total: 0, results: [] },
              },
            ],
          },
        };
      });
      const result = await mcp.call("get_precondition", { precondition_key: "PRE-1" });
      expect(result.isError).toBeFalsy();
      expect(calls).toBe(2);
    } finally {
      process.env.XRAY_LOOKUP_RETRY_DELAYS_MS = "";
    }
  });
});

describe("evidence fence through the tools", () => {
  it("update_test_run_step refuses an evidence path outside the allowed folders before touching Xray", async () => {
    const result = await mcp.call("update_test_run_step", {
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      step_number: 1,
      evidence_paths: [`${process.env.HOME ?? "/Users/someone"}/.ssh/id_rsa`],
    });
    expect(result.isError).toBe(true);
    expect(xray.graphql).not.toHaveBeenCalled();
  });
});
