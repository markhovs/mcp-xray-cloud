import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkAgainstXraySchema } from "./harness.js";

// The schema check must catch the bugs that slipped past mocked tests and were only found live.
describe("Xray schema check", () => {
  it("flags an unknown input type (old create_test bug)", () => {
    const errors = checkAgainstXraySchema(
      `mutation ($testType: TestTypeInput!, $jira: JSON!) { createTest(testType: $testType, jira: $jira) { warnings } }`,
      { testType: { name: "Manual" }, jira: {} },
    );
    expect(errors.join(" ")).toContain('Variable "$testType" of type "TestTypeInput!"');
  });

  it("flags an unknown argument (old create_test_execution bug)", () => {
    const errors = checkAgainstXraySchema(
      `mutation ($jira: JSON!, $testPlanId: String) { createTestExecution(jira: $jira, testPlanId: $testPlanId) { warnings } }`,
      { jira: {}, testPlanId: "1" },
    );
    expect(errors.join(" ")).toContain('Unknown argument "testPlanId"');
  });

  it("flags a field the return type does not have (old update_test bug)", () => {
    const errors = checkAgainstXraySchema(
      `mutation ($issueId: String!, $t: UpdateTestTypeInput!) { updateTestType(issueId: $issueId, testType: $t) { warnings } }`,
      { issueId: "1", t: { id: "x" } },
    );
    expect(errors.join(" ")).toContain('Cannot query field "warnings" on type "Test"');
  });

  it("flags variables that do not match their declared types", () => {
    const errors = checkAgainstXraySchema(
      `query ($jql: String!, $limit: Int!) { getTests(jql: $jql, limit: $limit) { total } }`,
      {
        jql: "project = X",
        limit: "fifty",
      },
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it("accepts a valid document", () => {
    expect(
      checkAgainstXraySchema(`query ($jql: String!, $limit: Int!) { getTests(jql: $jql, limit: $limit) { total } }`, {
        jql: "project = X",
        limit: 5,
      }),
    ).toEqual([]);
  });
});

// Static scan: every GraphQL document literal in the source must be valid against Xray's schema,
// whether or not a unit test exercises it. Interpolated documents are checked by the tool tests.
const srcDir = fileURLToPath(new URL("..", import.meta.url));
const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts") && !f.includes("__tests__"))
  .map((f) => ({ file: f, text: readFileSync(join(srcDir, f), "utf8") }));
const documents = sources.flatMap(({ file, text }) =>
  [...text.matchAll(/`\s*((?:query|mutation)\b[^`]*)`/g)]
    .map((m) => m[1] ?? "")
    .filter((doc) => doc.includes("{") && !doc.includes("${"))
    .map((doc) => ({ file, doc })),
);

describe("GraphQL documents in src/", () => {
  it("finds the documents to check", () => {
    expect(documents.length).toBeGreaterThan(25);
  });

  it.each(documents.map((d) => [`${d.file}: ${d.doc.replace(/\s+/g, " ").slice(0, 70)}`, d.doc]))(
    "%s",
    (_label, doc) => {
      // Variables are not known statically; only the document shape is validated here.
      expect(checkAgainstXraySchema(doc)).toEqual([]);
    },
  );
});
