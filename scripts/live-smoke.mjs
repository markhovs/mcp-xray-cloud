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
try {
  const { tools } = await client.listTools();
  check("tools/list", tools.length === 33 && tools.every((t) => t.outputSchema), `${tools.length} tools`);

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
      `added=${r.sc?.addedTestIssueIds?.length} notFound=${r.sc?.notFoundKeys}`,
    );
    r = await call("get_test_plan", { test_plan_key: created.testPlan.key });
    check("get_test_plan", !r.isError && r.sc?.tests?.some((t) => t.key === TEST), `tests=${r.sc?.totalTests}`);
  }

  // No create_test_set tool exists yet: create one via the raw API for this test.
  try {
    const d = await raw(
      `mutation ($jira: JSON!) { createTestSet(jira: $jira) { testSet { issueId jira(fields: ["key"]) } warnings } }`,
      {
        jira: {
          fields: {
            summary: `[MCP smoke test] ${tag} set — safe to delete`,
            project: { key: PROJECT },
            labels: ["mcp-smoke-test"],
          },
        },
      },
    );
    created.testSet = { key: d.createTestSet.testSet.jira.key, issueId: d.createTestSet.testSet.issueId };
  } catch (e) {
    check("(setup) raw createTestSet", false, e.message);
  }
  if (created.testSet) {
    r = await call("add_tests_to_test_set", { test_set_key: created.testSet.key, test_keys: [TEST] });
    check("add_tests_to_test_set", !r.isError && r.sc?.addedTestIssueIds?.length === 1, r.text);
    r = await call("get_test_set", { test_set_key: created.testSet.key });
    check(
      "get_test_set",
      !r.isError && r.sc?.tests?.some((t) => t.key === TEST),
      r.isError ? r.text : `tests=${r.sc?.totalTests}`,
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
    `added=${r.sc?.addedTestIssueIds?.length} warnings=${r.sc?.warnings}`,
  );
  r = await call("get_test_execution", { test_execution_key: EXEC });
  check(
    "get_test_execution",
    !r.isError && r.sc?.runs?.[0]?.testKey === TEST,
    `runs=${r.sc?.totalRuns} status=${r.sc?.runs?.[0]?.status}`,
  );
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

  r = await call("export_cucumber_features", { test_keys: TEST });
  console.log(`INFO  export_cucumber_features on a Manual test → isError=${r.isError}: ${short(r.text, 200)}`);
} catch (e) {
  check("scenario aborted", false, e.message);
} finally {
  await client.close();
}

// ---------- cleanup (raw API; the server has no delete tools yet) ----------
const deletes = [
  ["testExecution", "deleteTestExecution"],
  ["testPlan", "deleteTestPlan"],
  ["testSet", "deleteTestSet"],
  ["test", "deleteTest"],
];
const leftovers = [];
if (process.env.SMOKE_KEEP === "1") {
  console.log("CLEANUP skipped (SMOKE_KEEP=1)");
} else {
  for (const [kind, mutation] of deletes) {
    const item = created[kind];
    if (!item) continue;
    try {
      await raw(`mutation ($id: String!) { ${mutation}(issueId: $id) }`, { id: item.issueId });
      console.log(`CLEANUP deleted ${kind} ${item.key}`);
    } catch (e) {
      leftovers.push(item.key);
      console.log(`CLEANUP could not delete ${kind} ${item.key}: ${short(e.message)}`);
    }
  }
}
console.log(`\nCREATED ${JSON.stringify(Object.fromEntries(Object.entries(created).map(([k, v]) => [k, v.key])))}`);
if (leftovers.length) console.log(`LEFTOVERS (delete manually): ${leftovers.join(", ")}`);
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
