import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  aRun,
  connect,
  EXPECTED_TOOL_COUNT,
  type FakeXray,
  fakeXray,
  keysInJql,
  routeGraphql,
  schemaViolations,
  textOf,
} from "./harness.js";

// Contract test: every tool runs end-to-end against a fake Xray that answers in the shapes of the real
// schema. Each call must succeed, send schema-valid GraphQL (checked in afterEach) and return
// structuredContent that satisfies the tool's own outputSchema (checked by the MCP client).

const issue = (key: string) => ({ issueId: `id-${key}`, jira: { key, summary: `Summary of ${key}`, status: "Open" } });
const page = (results: unknown[]) => ({ total: results.length, start: 0, limit: 100, results });
const echo =
  (extra: (key: string) => Record<string, unknown> = () => ({})) =>
  (v: Record<string, unknown>) =>
    page(keysInJql(v.jql).map((k) => ({ ...issue(k), ...extra(k) })));
const step = (id: string) => ({ id, action: `do ${id}`, data: "", result: `ok ${id}` });
const added = { added: [], addedTestExecutions: [], warning: null };
const folder = { name: "A", path: "/A", testsCount: 1, preconditionsCount: 0 };

const ROUTES = {
  getTests: echo(() => ({
    projectId: "p1",
    testType: { name: "Manual Feature Test" },
    steps: [step("st-1"), step("st-2"), step("st-3")],
    folder: { path: "/A" },
    gherkin: null,
    unstructured: null,
    preconditions: page([issue("PRE-1")]),
  })),
  getPreconditions: echo(() => ({
    preconditionType: { name: "Manual" },
    definition: "Logged in",
    folder: null,
    tests: page([issue("T-1")]),
  })),
  getTestPlans: echo(() => ({ tests: page([issue("T-1")]), testExecutions: page([issue("E-1")]) })),
  getTestSets: echo(() => ({ tests: page([issue("T-1")]) })),
  getTestExecutions: echo(() => ({ testEnvironments: ["CWP_STAGE"], testRuns: page([]) })),
  getTestRun: {
    ...aRun("run-1", [{ id: "st-1" }, { id: "st-2" }]),
    evidence: [{ id: "ev-1", filename: "a.json" }],
  },
  getTestRuns: page([
    {
      id: "run-1",
      status: { name: "PASSED" },
      startedOn: null,
      finishedOn: "2026-12-01T10:00:00Z",
      executedById: null,
      defects: [],
      test: { jira: { key: "T-1" } },
      testExecution: { jira: { key: "E-1", summary: "Sprint run" } },
    },
  ]),
  getProjectSettings: {
    projectId: "p1",
    testEnvironments: ["CWP_STAGE"],
    defectIssueTypes: ["Defect"],
    testTypeSettings: {
      defaultTestTypeId: "t1",
      testTypes: [
        { id: "t1", name: "Manual Feature Test", kind: "Steps" },
        { id: "t2", name: "Cucumber", kind: "Gherkin" },
        { id: "t3", name: "API Test", kind: "Unstructured" },
      ],
    },
  },
  getStatuses: [{ name: "PASSED", final: true, description: "ok" }],
  getStepStatuses: [{ name: "PASSED", testStatus: { name: "PASSED" } }],
  getFolder: { ...folder, path: "/", folders: [folder] },
  createTest: { test: issue("T-NEW"), warnings: [] },
  createTestPlan: { testPlan: issue("P-NEW"), warnings: [] },
  createTestSet: { testSet: issue("S-NEW"), warnings: [] },
  createTestExecution: { testExecution: issue("E-NEW"), warnings: [] },
  createPrecondition: { precondition: issue("PRE-NEW"), warnings: [] },
  createFolder: { folder, warnings: [] },
  addTestsToFolder: { folder, warnings: [] },
  addTestStep: { id: "st-new" },
  updateTestStep: { warnings: [] },
  removeTestStep: "ok",
  removeAllTestSteps: "ok",
  updateTestType: { issueId: "id-T-1" },
  updateGherkinTestDefinition: { issueId: "id-T-1" },
  updateUnstructuredTestDefinition: { issueId: "id-T-1" },
  updateTestFolder: "ok",
  updatePrecondition: { issueId: "id-PRE-1" },
  addPreconditionsToTest: added,
  removePreconditionsFromTest: "ok",
  addTestsToTestPlan: added,
  removeTestsFromTestPlan: "ok",
  addTestExecutionsToTestPlan: added,
  removeTestExecutionsFromTestPlan: "ok",
  addTestsToTestSet: added,
  removeTestsFromTestSet: "ok",
  addTestsToTestExecution: added,
  removeTestsFromTestExecution: "ok",
  addTestEnvironmentsToTestExecution: {
    associatedTestEnvironments: ["CWP_STAGE"],
    createdTestEnvironments: [],
    warning: null,
  },
  removeTestEnvironmentsFromTestExecution: "ok",
  updateTestRunStatus: "ok",
  updateTestRunComment: "ok",
  updateTestRunStep: { addedDefects: [], warnings: [] },
  updateTestRun: { warnings: [] },
  addEvidenceToTestRun: { addedEvidence: ["ev-2"], warnings: [] },
  addDefectsToTestRun: { addedDefects: ["D-1"], warnings: [] },
  removeDefectsFromTestRun: "ok",
  removeDefectsFromTestRunStep: { removedDefects: ["D-1"], warnings: [] },
  removeEvidenceFromTestRun: { removedEvidence: ["ev-1"], warnings: [] },
  removeEvidenceFromTestRunStep: { removedEvidence: ["ev-1"], warnings: [] },
  resetTestRun: "ok",
  deleteTest: "ok",
};

let evidenceFile = "";
const run = { test_execution_key: "E-1", test_key: "T-1" };

/** Sample arguments for every tool. A tool without an entry fails the coverage check below. */
const SAMPLE_ARGS: Record<string, () => Record<string, unknown>> = {
  get_project_settings: () => ({ project_key: "OEP" }),
  delete_xray_issue: () => ({ key: "T-1", kind: "test" }),
  list_tests: () => ({ project_key: "OEP", jql: "status = Open", labels: "a,b", folder_path: "/A" }),
  get_test: () => ({ test_key: "T-1" }),
  create_test: () => ({
    project_key: "OEP",
    summary: "S",
    steps: [{ action: "a" }],
    labels: ["x"],
    folder_path: "/A",
    precondition_keys: "PRE-1",
  }),
  update_test: () => ({ test_key: "T-1", test_type: "Manual", folder_path: "/B", summary: "ignored" }),
  add_test_steps: () => ({ test_key: "T-1", steps: [{ action: "a" }, { action: "b" }], position: 2 }),
  update_test_step: () => ({ test_key: "T-1", step_number: 2, result: "r" }),
  remove_test_steps: () => ({ test_key: "T-1", step_numbers: [1, 3] }),
  list_preconditions: () => ({ project_key: "OEP" }),
  get_precondition: () => ({ precondition_key: "PRE-1" }),
  create_precondition: () => ({ project_key: "OEP", summary: "Pre", definition: "Logged in", test_keys: "T-1" }),
  update_precondition: () => ({ precondition_key: "PRE-1", definition: "New" }),
  add_preconditions_to_test: () => ({ test_key: "T-1", precondition_keys: ["PRE-1"] }),
  remove_preconditions_from_test: () => ({ test_key: "T-1", precondition_keys: "PRE-1" }),
  get_folder: () => ({ project_key: "OEP" }),
  create_folder: () => ({ project_key: "OEP", path: "/A", test_keys: "T-1" }),
  move_tests_to_folder: () => ({ project_key: "OEP", path: "/A", test_keys: ["T-1"] }),
  list_test_plans: () => ({ jql: "project = OEP", start: 50 }),
  get_test_plan: () => ({ test_plan_key: "P-1" }),
  create_test_plan: () => ({ project_key: "OEP", summary: "P", test_keys: "T-1" }),
  add_tests_to_test_plan: () => ({ test_plan_key: "P-1", test_keys: "T-1, T-2" }),
  remove_tests_from_test_plan: () => ({ test_plan_key: "P-1", test_keys: ["T-1"] }),
  add_test_executions_to_test_plan: () => ({ test_plan_key: "P-1", test_execution_keys: ["E-1"] }),
  remove_test_executions_from_test_plan: () => ({ test_plan_key: "P-1", test_execution_keys: "E-1" }),
  list_test_executions: () => ({ project_key: "OEP" }),
  get_test_execution: () => ({ test_execution_key: "E-1", runs_start: 100 }),
  create_test_execution: () => ({
    project_key: "OEP",
    summary: "E",
    test_plan_key: "P-1",
    test_environments: "CWP_STAGE",
    test_keys: ["T-1"],
  }),
  add_tests_to_test_execution: () => ({ test_execution_key: "E-1", test_keys: ["T-1"] }),
  remove_tests_from_test_execution: () => ({ test_execution_key: "E-1", test_keys: ["T-1"] }),
  update_test_execution_environments: () => ({ test_execution_key: "E-1", add: "CWP_STAGE", remove: ["OLD"] }),
  list_test_sets: () => ({ project_key: "OEP" }),
  get_test_set: () => ({ test_set_key: "S-1" }),
  create_test_set: () => ({ project_key: "OEP", summary: "S", test_keys: ["T-1"] }),
  add_tests_to_test_set: () => ({ test_set_key: "S-1", test_keys: ["T-1"] }),
  remove_tests_from_test_set: () => ({ test_set_key: "S-1", test_keys: ["T-1"] }),
  get_test_run: () => run,
  get_test_run_history: () => ({ test_keys: "T-1", statuses: ["FAILED"], test_plan_key: "P-1" }),
  update_test_run_status: () => ({ ...run, status: "PASSED", comment: "c" }),
  update_test_run_step: () => ({
    ...run,
    step_number: 1,
    status: "PASSED",
    actual_result: "ok",
    defect_keys: ["D-1"],
    evidence_paths: [evidenceFile],
  }),
  update_test_run: () => ({ ...run, comment: "c", started_on: "2026-12-01T10:00:00.123Z" }),
  add_evidence_to_test_run: () => ({
    ...run,
    evidence: [{ filename: "n.txt", mime_type: "text/plain", data: "aGk=" }],
  }),
  add_defects_to_test_run: () => ({ ...run, defect_keys: ["D-1"] }),
  remove_defects_from_test_run: () => ({ ...run, defect_keys: "D-1", step_number: 2 }),
  remove_evidence_from_test_run: () => ({ ...run, filenames: "a.json" }),
  reset_test_run: () => run,
  import_execution_results: () => ({ results_json: "{}" }),
  import_cucumber_results: () => ({ cucumber_json: "[]" }),
  import_junit_results: () => ({ junit_xml: "<testsuite/>" }),
  import_testng_results: () => ({ testng_xml: "<testng-results/>" }),
  import_nunit_results: () => ({ nunit_xml: "<test-run/>" }),
  import_robot_results: () => ({ robot_xml: "<robot/>" }),
  import_behave_results: () => ({ behave_json: "[]" }),
  import_feature_file: () => ({ project_key: "OEP", feature_content: "Feature: X" }),
  export_cucumber_features: () => ({ test_keys: "T-1" }),
};

let xray: FakeXray;
let mcp: Awaited<ReturnType<typeof connect>>;
let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "xray-contract-"));
  evidenceFile = join(dir, "step.json");
  await writeFile(evidenceFile, "{}");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  xray = fakeXray();
  routeGraphql(xray, ROUTES);
  xray.restPost.mockResolvedValue({ id: "1", key: "E-9", self: "https://x" });
  xray.restGet.mockResolvedValue("Feature: X");
  mcp = await connect(xray);
});

afterEach(async () => {
  await mcp.close();
  const violations = schemaViolations.splice(0);
  expect(violations, "GraphQL sent by the server must match Xray's schema").toEqual([]);
});

describe("tool contract", () => {
  it("has sample arguments for every registered tool", async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(SAMPLE_ARGS).sort());
  });

  it.each(Object.keys(SAMPLE_ARGS))(
    "%s runs against Xray's schema and returns valid structured output",
    async (name) => {
      const args = SAMPLE_ARGS[name]?.() ?? {};
      const result = await mcp.call(name, args);
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(result.structuredContent).toBeDefined();
    },
  );
});
