#!/usr/bin/env node
// Live smoke test: drives the built server (dist/index.js) over stdio against a real Xray Cloud
// tenant, exercising every tool family, then deletes everything it created.
//
//   XRAY_CLIENT_ID=… XRAY_CLIENT_SECRET=… npm run test:live -- <PROJECT_KEY>
//
// Creates a test, plan, set and execution (summaries start with "[MCP smoke test]", label
// "mcp-smoke-test") and deletes them at the end; SMOKE_KEEP=1 keeps them for inspection.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const PROJECT = process.argv[2];
if (!PROJECT) {
  console.error("Usage: npm run test:live -- <PROJECT_KEY>");
  process.exit(2);
}
const require = createRequire(join(REPO, "package.json"));
const { Client } = require("@modelcontextprotocol/client");
const { StdioClientTransport, getDefaultEnvironment } = require("@modelcontextprotocol/client/stdio");

const xrayEnv = Object.fromEntries(
  ["XRAY_CLIENT_ID", "XRAY_CLIENT_SECRET", "XRAY_BASE_URL"].flatMap((k) =>
    process.env[k] ? [[k, process.env[k]]] : [],
  ),
);
if (!xrayEnv.XRAY_CLIENT_ID || !xrayEnv.XRAY_CLIENT_SECRET) {
  console.error("Set XRAY_CLIENT_ID and XRAY_CLIENT_SECRET.");
  process.exit(2);
}
const BASE = (xrayEnv.XRAY_BASE_URL ?? "https://xray.cloud.getxray.app").replace(/\/$/, "");

// --- raw GraphQL, only for setup/cleanup the server has no tool for ---
let token;
async function raw(query, variables) {
  token ??= (
    await (
      await fetch(`${BASE}/api/v2/authenticate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: xrayEnv.XRAY_CLIENT_ID, client_secret: xrayEnv.XRAY_CLIENT_SECRET }),
      })
    ).text()
  ).replace(/^"|"$/g, "");
  const res = await fetch(`${BASE}/api/v2/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  return json.data;
}

// --- harness ---
const results = [];
const created = {}; // kind -> { key, issueId }
const short = (s, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\n/g, " ⏎ ");
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${short(detail)}` : ""}`);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(REPO, "dist/index.js")],
  env: { ...getDefaultEnvironment(), ...xrayEnv },
  stderr: "ignore",
});
const client = new Client({ name: "live-smoke", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
await client.connect(transport);
check(
  "connect + negotiate",
  true,
  `protocol ${client.getNegotiatedProtocolVersion()}, server ${client.getServerVersion()?.version}`,
);

async function call(name, args) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  return { isError: !!r.isError, text, sc: r.structuredContent };
}

const tag = new Date().toISOString().slice(0, 16).replace("T", " ");
const FOLDER = `/MCP smoke test ${tag.replace(/[: ]/g, "-")}`;
let projectId;
let folderCreated = false;
try {
  const { tools } = await client.listTools();
  check("tools/list", tools.length >= 55 && tools.every((t) => t.outputSchema), `${tools.length} tools`);

  // ---------- reads ----------
  let r = await call("list_tests", { project_key: PROJECT, limit: 3 });
  check("list_tests", !r.isError && Array.isArray(r.sc?.tests), `total=${r.sc?.total} first=${r.sc?.tests?.[0]?.key}`);
  r = await call("list_test_executions", { project_key: PROJECT, limit: 2 });
  check("list_test_executions", !r.isError && r.sc?.testExecutions, `total=${r.sc?.total}`);
  r = await call("list_test_plans", { project_key: PROJECT, limit: 2 });
  check("list_test_plans", !r.isError && r.sc?.testPlans, `total=${r.sc?.total}`);
  r = await call("list_test_sets", { project_key: PROJECT, limit: 2 });
  check("list_test_sets", !r.isError && r.sc?.testSets, `total=${r.sc?.total}`);
  r = await call("get_test", { test_key: `${PROJECT}-999999999` });
  check("get_test unknown key → isError", r.isError, r.text);
  r = await call("get_project_settings", { project_key: PROJECT });
  check(
    "get_project_settings",
    !r.isError && r.sc?.testTypes?.some((t) => t.isDefault) && r.sc.runStatuses.length > 0,
    r.isError
      ? r.text
      : `types=${r.sc.testTypes.length} runStatuses=${r.sc.runStatuses.map((x) => x.name)} envs=${r.sc.testEnvironments.length}`,
  );
  projectId = r.sc?.projectId;
  r = await call("list_tests", { project_key: PROJECT, limit: 2, start: 2 });
  check(
    "list_tests paging",
    !r.isError && r.sc?.start === 2 && r.sc?.nextStart === 4,
    `start=${r.sc?.start} next=${r.sc?.nextStart}`,
  );
  r = await call("get_folder", { project_key: PROJECT });
  check(
    "get_folder /",
    !r.isError && Array.isArray(r.sc?.subfolders),
    r.isError
      ? r.text
      : `tests=${r.sc.testsCount} subfolders=${r.sc.subfolders.length} first=${r.sc.subfolders[0]?.path}`,
  );

  // ---------- test authoring ----------
  r = await call("create_test", {
    project_key: PROJECT,
    summary: `[MCP smoke test] ${tag} — safe to delete`,
    description: "Created by the mcp-xray-cloud live smoke test. Safe to delete.",
    test_type: "Manual",
    labels: "mcp-smoke-test",
    steps: [
      { action: "Open the app", data: "user: smoke", result: "App loads" },
      { action: "Do the thing", result: "Thing is done" },
    ],
  });
  check(
    "create_test (legacy 'Manual' → project type)",
    !r.isError && !!r.sc?.key && r.sc.testTypeKind === "Steps",
    r.isError ? r.text : `${r.sc.key} type="${r.sc.testType}" warnings=${r.sc.warnings.length}`,
  );
  if (r.isError) throw new Error("cannot continue without a test");
  created.test = { key: r.sc.key, issueId: r.sc.issueId };
  const TEST = r.sc.key;

  r = await call("add_test_steps", { test_key: TEST, steps: [{ action: "Step three", result: "Third ok" }] });
  check("add_test_steps", !r.isError && r.sc?.addedStepIds?.length === 1, r.text);
  r = await call("update_test_step", { test_key: TEST, step_number: 3, result: "Third ok (edited)" });
  check("update_test_step", !r.isError && r.sc?.updatedFields?.includes("result"), r.text);
  r = await call("get_test", { test_key: TEST });
  check(
    "get_test structured steps",
    !r.isError &&
      r.sc?.steps?.length === 3 &&
      r.sc.steps[2].result === "Third ok (edited)" &&
      r.sc.labels.includes("mcp-smoke-test"),
    `steps=${r.sc?.steps?.length} type=${r.sc?.testType} labels=${r.sc?.labels}`,
  );
  // Insert at position 1, check order, then remove it again.
  r = await call("add_test_steps", {
    test_key: TEST,
    position: 1,
    steps: [{ action: "Inserted first", result: "ok" }],
  });
  check("add_test_steps at position 1", !r.isError, r.text);
  r = await call("get_test", { test_key: TEST });
  check(
    "inserted step is step 1",
    r.sc?.steps?.[0]?.action === "Inserted first" && r.sc.steps[1]?.action === "Open the app",
    `order=${r.sc?.steps?.map((x) => x.action).join(" | ")}`,
  );
  r = await call("remove_test_steps", { test_key: TEST, step_numbers: [1] });
  check("remove_test_steps", !r.isError && r.sc?.remainingSteps === 3, r.text);
  r = await call("get_test", { test_key: TEST });
  check(
    "steps back to original",
    r.sc?.steps?.length === 3 && r.sc.steps[0].action === "Open the app",
    `order=${r.sc?.steps?.map((x) => x.action).join(" | ")}`,
  );

  r = await call("list_tests", { project_key: PROJECT, labels: ["mcp-smoke-test"], jql: `key = ${TEST}` });
  check("list_tests jql + labels", r.sc?.tests?.[0]?.key === TEST, `total=${r.sc?.total}`);

  // Folders
  r = await call("create_folder", { project_key: PROJECT, path: FOLDER, test_keys: TEST });
  folderCreated = !r.isError;
  check(
    "create_folder (+ test)",
    !r.isError,
    r.isError ? r.text : `path=${r.sc.folder.path} tests=${r.sc.folder.testsCount}`,
  );
  r = await call("get_folder", { project_key: PROJECT });
  check(
    "get_folder lists the new folder",
    r.sc?.subfolders?.some((f) => f.path === FOLDER),
    r.isError ? r.text : `subfolders=${r.sc?.subfolders?.map((f) => `${f.path}(${f.testsCount})`)}`,
  );
  r = await call("get_folder", { project_key: PROJECT, path: FOLDER });
  check("get_folder on the new folder", r.sc?.testsCount === 1, r.isError ? r.text : `tests=${r.sc?.testsCount}`);
  r = await call("list_tests", { project_key: PROJECT, folder_path: FOLDER });
  check(
    "list_tests folder_path",
    r.sc?.tests?.some((t) => t.key === TEST && t.folder === FOLDER),
    r.isError ? r.text : `total=${r.sc?.total} folder=${r.sc?.tests?.[0]?.folder}`,
  );
  r = await call("update_test", { test_key: TEST, folder_path: "/" });
  check("update_test folder → root", !r.isError && r.sc?.updated?.includes("folder"), r.text);
  r = await call("move_tests_to_folder", { project_key: PROJECT, path: FOLDER, test_keys: TEST });
  check("move_tests_to_folder", !r.isError, r.text);
  r = await call("get_test", { test_key: TEST });
  check("get_test shows folder", r.sc?.folder === FOLDER, `folder=${r.sc?.folder}`);

  // Preconditions
  r = await call("create_precondition", {
    project_key: PROJECT,
    summary: `[MCP smoke test] ${tag} precondition — safe to delete`,
    labels: "mcp-smoke-test",
    definition: "User is logged in (smoke)",
    test_keys: TEST,
  });
  check(
    "create_precondition (+ test)",
    !r.isError && r.sc?.linkedTestIssueIds?.length === 1,
    r.isError ? r.text : r.sc.key,
  );
  if (!r.isError) created.precondition = { key: r.sc.key, issueId: r.sc.issueId };
  if (created.precondition) {
    const PRE = created.precondition.key;
    r = await call("get_precondition", { precondition_key: PRE });
    check(
      "get_precondition",
      r.sc?.definition === "User is logged in (smoke)" && r.sc.tests.some((t) => t.key === TEST),
      r.isError ? r.text : `type=${r.sc.preconditionType} tests=${r.sc.testsPage.total}`,
    );
    r = await call("update_precondition", { precondition_key: PRE, definition: "User is logged in (edited)" });
    check("update_precondition", !r.isError, r.text);
    r = await call("remove_preconditions_from_test", { test_key: TEST, precondition_keys: PRE });
    check("remove_preconditions_from_test", !r.isError && r.sc?.removedKeys?.length === 1, r.text);
    r = await call("add_preconditions_to_test", { test_key: TEST, precondition_keys: [PRE] });
    check("add_preconditions_to_test", !r.isError, `added=${r.sc?.addedIssueIds?.length} ${r.isError ? r.text : ""}`);
    r = await call("get_test", { test_key: TEST });
    check(
      "get_test shows precondition",
      r.sc?.preconditions?.some((x) => x.key === PRE),
      `pre=${r.sc?.preconditions?.map((x) => x.key)}`,
    );
    r = await call("list_preconditions", { project_key: PROJECT, jql: `key = ${PRE}` });
    check("list_preconditions", r.sc?.preconditions?.[0]?.key === PRE, `total=${r.sc?.total}`);
  }

  r = await call("update_test", { test_key: TEST, test_type: "Manual Regression Test" });
  check("update_test change type", !r.isError && r.sc?.testTypeChangedTo === "Manual Regression Test", r.text);
  r = await call("update_test", { test_key: TEST, test_type: "manual feature test" });
  check(
    "update_test change type back (case-insensitive)",
    !r.isError && r.sc?.testTypeChangedTo === "Manual Feature Test",
    r.text,
  );
  r = await call("update_test", { test_key: TEST, test_type: "Nope" });
  check("update_test unknown type → isError listing types", r.isError && r.text.includes("Available:"), r.text);
  r = await call("update_test", { test_key: TEST, summary: "ignored" });
  check(
    "update_test reports unapplied Jira fields",
    !r.isError && r.sc?.jiraFieldsNotApplied?.includes("summary"),
    r.text,
  );

  // ---------- plan / set ----------
  r = await call("create_test_plan", {
    project_key: PROJECT,
    summary: `[MCP smoke test] ${tag} plan — safe to delete`,
  });
  check("create_test_plan", !r.isError && !!r.sc?.key, r.isError ? r.text : r.sc.key);
  if (!r.isError) created.testPlan = { key: r.sc.key, issueId: r.sc.issueId };
  if (created.testPlan) {
    r = await call("add_tests_to_test_plan", {
      test_plan_key: created.testPlan.key,
      test_keys: `${TEST}, ${PROJECT}-999999999`,
    });
    check(
      "add_tests_to_test_plan (+ unknown key reported)",
      !r.isError && r.sc?.notFoundKeys?.length === 1,
      `added=${r.sc?.addedIssueIds?.length} notFound=${r.sc?.notFoundKeys}`,
    );
    r = await call("get_test_plan", { test_plan_key: created.testPlan.key });
    check("get_test_plan", !r.isError && r.sc?.tests?.some((t) => t.key === TEST), `tests=${r.sc?.testsPage?.total}`);
  }

  r = await call("create_test_set", {
    project_key: PROJECT,
    summary: `[MCP smoke test] ${tag} set — safe to delete`,
    labels: "mcp-smoke-test",
    test_keys: [TEST],
  });
  check(
    "create_test_set (+ test)",
    !r.isError && r.sc?.includedTestIssueIds?.length === 1,
    r.isError ? r.text : r.sc.key,
  );
  if (!r.isError) created.testSet = { key: r.sc.key, issueId: r.sc.issueId };
  if (created.testSet) {
    r = await call("remove_tests_from_test_set", { test_set_key: created.testSet.key, test_keys: TEST });
    check("remove_tests_from_test_set", !r.isError && r.sc?.removedKeys?.length === 1, r.text);
    r = await call("add_tests_to_test_set", { test_set_key: created.testSet.key, test_keys: [TEST] });
    check("add_tests_to_test_set", !r.isError && r.sc?.addedIssueIds?.length === 1, r.text);
    r = await call("get_test_set", { test_set_key: created.testSet.key });
    check(
      "get_test_set",
      !r.isError && r.sc?.tests?.some((t) => t.key === TEST),
      r.isError ? r.text : `tests=${r.sc?.testsPage?.total}`,
    );
  }

  // ---------- execution & runs ----------
  r = await call("create_test_execution", {
    project_key: PROJECT,
    summary: `[MCP smoke test] ${tag} execution — safe to delete`,
    ...(created.testPlan ? { test_plan_key: created.testPlan.key } : {}),
    test_keys: [TEST],
  });
  check(
    "create_test_execution (with plan + test)",
    !r.isError && r.sc?.includedTestIssueIds?.length === 1,
    r.isError ? r.text : r.sc.key,
  );
  if (r.isError) throw new Error("cannot continue without an execution");
  created.testExecution = { key: r.sc.key, issueId: r.sc.issueId };
  const EXEC = r.sc.key;

  r = await call("add_tests_to_test_execution", { test_execution_key: EXEC, test_keys: [TEST] });
  check(
    "add_tests_to_test_execution (already present)",
    !r.isError,
    `added=${r.sc?.addedIssueIds?.length} warnings=${r.sc?.warnings}`,
  );
  r = await call("get_test_execution", { test_execution_key: EXEC });
  check(
    "get_test_execution",
    !r.isError && r.sc?.runs?.[0]?.testKey === TEST,
    `runs=${r.sc?.runsPage?.total} status=${r.sc?.runs?.[0]?.status}`,
  );
  r = await call("update_test_execution_environments", { test_execution_key: EXEC, add: "CWP_STAGE" });
  check("environments add", !r.isError && r.sc?.added?.includes("CWP_STAGE"), r.text);
  r = await call("get_test_execution", { test_execution_key: EXEC });
  check(
    "get_test_execution shows environment",
    r.sc?.testEnvironments?.includes("CWP_STAGE"),
    `envs=${r.sc?.testEnvironments}`,
  );
  r = await call("update_test_execution_environments", { test_execution_key: EXEC, remove: "CWP_STAGE" });
  check("environments remove", !r.isError, r.text);
  if (created.testPlan) {
    r = await call("remove_test_executions_from_test_plan", {
      test_plan_key: created.testPlan.key,
      test_execution_keys: EXEC,
    });
    check("remove_test_executions_from_test_plan", !r.isError, r.text);
    r = await call("add_test_executions_to_test_plan", {
      test_plan_key: created.testPlan.key,
      test_execution_keys: [EXEC],
    });
    check("add_test_executions_to_test_plan", !r.isError && r.sc?.addedIssueIds?.length === 1, r.text);
    r = await call("get_test_plan", { test_plan_key: created.testPlan.key });
    check(
      "get_test_plan lists execution",
      r.sc?.testExecutions?.some((e) => e.key === EXEC),
      `execs=${r.sc?.testExecutions?.map((e) => e.key)}`,
    );
  }
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check(
    "get_test_run",
    !r.isError && r.sc?.steps?.length === 3,
    `runId=${r.sc?.runId} steps=${r.sc?.steps?.length} status=${r.sc?.status}`,
  );

  const dir = mkdtempSync(join(tmpdir(), "xray-smoke-"));
  const evidenceFile = join(dir, "step1-response.json");
  writeFileSync(evidenceFile, JSON.stringify({ ok: true, at: new Date().toISOString() }, null, 2));

  r = await call("update_test_run_step", {
    test_execution_key: EXEC,
    test_key: TEST,
    step_number: 1,
    status: "PASSED",
    actual_result: "App loaded (smoke)",
    comment: "smoke comment",
    evidence_paths: [evidenceFile],
  });
  check(
    "update_test_run_step (+ file evidence)",
    !r.isError && r.sc?.evidenceCount === 1,
    r.isError ? r.text : `fields=${r.sc.updatedFields} warnings=${r.sc.warnings}`,
  );
  r = await call("update_test_run_step", {
    test_execution_key: EXEC,
    test_key: TEST,
    step_number: 1,
    evidence_paths: [join(dir, "nope.png")],
  });
  check("update_test_run_step bad path → isError", r.isError && r.text.includes("Cannot read evidence file"), r.text);

  r = await call("add_evidence_to_test_run", {
    test_execution_key: EXEC,
    test_key: TEST,
    evidence: [{ filename: "note.txt", mime_type: "text/plain", data: Buffer.from("run evidence").toString("base64") }],
  });
  check(
    "add_evidence_to_test_run",
    !r.isError && r.sc?.evidenceCount === 1,
    r.isError ? r.text : `ids=${r.sc.addedEvidenceIds.length}`,
  );
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check(
    "get_test_run shows evidence",
    r.sc?.evidence?.some((e) => e.filename === "note.txt") && r.sc.steps[0].evidence.length === 1,
    `run=${r.sc?.evidence?.map((e) => e.filename)} step1=${r.sc?.steps?.[0]?.evidence?.map((e) => e.filename)}`,
  );
  r = await call("remove_evidence_from_test_run", { test_execution_key: EXEC, test_key: TEST, filenames: "note.txt" });
  check("remove_evidence_from_test_run (run)", !r.isError, r.isError ? r.text : `removed=${r.sc.removedEvidence}`);
  r = await call("remove_evidence_from_test_run", {
    test_execution_key: EXEC,
    test_key: TEST,
    step_number: 1,
    filenames: "step1-response.json",
  });
  check("remove_evidence_from_test_run (step)", !r.isError, r.isError ? r.text : `removed=${r.sc.removedEvidence}`);
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check(
    "evidence gone",
    r.sc?.evidence?.length === 0 && r.sc.steps[0].evidence.length === 0,
    `run=${r.sc?.evidence?.length} step1=${r.sc?.steps?.[0]?.evidence?.length}`,
  );

  r = await call("update_test_run_status", {
    test_execution_key: EXEC,
    test_key: TEST,
    status: "PASSED",
    comment: "smoke passed",
  });
  check("update_test_run_status", !r.isError && r.sc?.status === "PASSED", r.text);

  const now = new Date();
  r = await call("update_test_run", {
    test_execution_key: EXEC,
    test_key: TEST,
    comment: "run-level smoke comment",
    started_on: new Date(now.getTime() - 60_000).toISOString(),
    finished_on: now.toISOString(),
  });
  check("update_test_run", !r.isError, r.isError ? r.text : `fields=${r.sc.updatedFields} warnings=${r.sc.warnings}`);
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check(
    "get_test_run reflects updates",
    !r.isError &&
      r.sc?.status === "PASSED" &&
      r.sc.steps[0].status === "PASSED" &&
      r.sc.steps[0].actualResult === "App loaded (smoke)",
    `run=${r.sc?.status} step1=${r.sc?.steps?.[0]?.status} actual=${r.sc?.steps?.[0]?.actualResult}`,
  );

  r = await call("reset_test_run", { test_execution_key: EXEC, test_key: TEST });
  check("reset_test_run", !r.isError, r.text);
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check("get_test_run after reset", !r.isError, `run=${r.sc?.status} step1=${r.sc?.steps?.[0]?.status}`);

  // ---------- import / export ----------
  r = await call("import_execution_results", {
    results_json: JSON.stringify({
      testExecutionKey: EXEC,
      tests: [{ testKey: TEST, status: "FAILED", comment: "imported (smoke)" }],
    }),
  });
  check(
    "import_execution_results (into our execution)",
    !r.isError && r.sc?.testExecutionKey === EXEC,
    r.isError ? r.text : `key=${r.sc.testExecutionKey}`,
  );
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check("run status after import", !r.isError && r.sc?.status === "FAILED", `run=${r.sc?.status}`);

  r = await call("get_test_run_history", { test_keys: TEST });
  check(
    "get_test_run_history",
    !r.isError && r.sc?.runs?.some((x) => x.executionKey === EXEC),
    r.isError ? r.text : `runs=${r.sc.total} first=${r.sc.runs[0]?.executionKey}:${r.sc.runs[0]?.status}`,
  );
  r = await call("get_test_run_history", { test_keys: TEST, statuses: "PASSED" });
  check("get_test_run_history status filter", !r.isError && r.sc?.total === 0, `total=${r.sc?.total} (run is FAILED)`);

  r = await call("remove_tests_from_test_execution", { test_execution_key: EXEC, test_keys: TEST });
  check("remove_tests_from_test_execution", !r.isError && r.sc?.removedKeys?.length === 1, r.text);
  r = await call("get_test_run", { test_execution_key: EXEC, test_key: TEST });
  check("run gone after removal", r.isError && r.text.includes("is not in execution"), r.text);

  r = await call("export_cucumber_features", { test_keys: TEST });
  console.log(`INFO  export_cucumber_features on a Manual test → isError=${r.isError}: ${short(r.text, 200)}`);
} catch (e) {
  check("scenario aborted", false, e.message);
} finally {
  // ---------- cleanup, through the server's own delete tool ----------
  const leftovers = [];
  if (process.env.SMOKE_KEEP === "1") {
    console.log("CLEANUP skipped (SMOKE_KEEP=1)");
  } else {
    for (const [kind, toolKind] of [
      ["testExecution", "test_execution"],
      ["testPlan", "test_plan"],
      ["testSet", "test_set"],
      ["precondition", "precondition"],
      ["test", "test"],
    ]) {
      const item = created[kind];
      if (!item) continue;
      const r = await call("delete_xray_issue", { key: item.key, kind: toolKind });
      if (r.isError) leftovers.push(item.key);
      console.log(
        `CLEANUP ${r.isError ? `could not delete ${item.key}: ${short(r.text)}` : `deleted ${kind} ${item.key}`}`,
      );
    }
    if (folderCreated && projectId) {
      try {
        await raw(
          `mutation ($projectId: String, $path: String!) { deleteFolder(projectId: $projectId, path: $path) }`,
          {
            projectId,
            path: FOLDER,
          },
        );
        console.log(`CLEANUP deleted folder ${FOLDER}`);
      } catch (e) {
        leftovers.push(`folder ${FOLDER}`);
        console.log(`CLEANUP could not delete folder ${FOLDER}: ${short(e.message)}`);
      }
    }
  }
  if (leftovers.length) console.log(`LEFTOVERS (delete manually): ${leftovers.join(", ")}`);
  await client.close();
}

console.log(`\nCREATED ${JSON.stringify(Object.fromEntries(Object.entries(created).map(([k, v]) => [k, v.key])))}`);
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
