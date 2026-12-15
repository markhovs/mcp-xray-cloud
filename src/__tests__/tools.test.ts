import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { XrayCloudClient } from "../client.js";
import { registerTestTools } from "../tools/tests.js";
import { registerTestPlanTools } from "../tools/test-plans.js";
import { registerTestExecutionTools } from "../tools/test-executions.js";
import { registerTestSetTools } from "../tools/test-sets.js";
import { registerTestRunTools } from "../tools/test-runs.js";
import { registerImportTools } from "../tools/imports.js";
import { registerExportTools } from "../tools/exports.js";

interface ToolConfig {
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

// Capture registered tools by spying on server.registerTool()
function createMockServer() {
  const tools = new Map<string, { config: ToolConfig; description: string; handler: Function }>();
  const server = {
    registerTool: vi.fn((name: string, config: ToolConfig, handler: Function) => {
      tools.set(name, { config, description: config.description ?? "", handler });
    }),
  } as unknown as McpServer;
  return { server, tools };
}

function registerAll() {
  const { server, tools } = createMockServer();
  const client = createMockClient();
  for (const register of [
    registerTestTools,
    registerTestPlanTools,
    registerTestExecutionTools,
    registerTestSetTools,
    registerTestRunTools,
    registerImportTools,
    registerExportTools,
  ]) {
    register(server, client);
  }
  return { tools, client };
}

function createMockClient() {
  return {
    graphql: vi.fn(),
    restPost: vi.fn(),
    restGet: vi.fn(),
  } as unknown as XrayCloudClient & {
    graphql: ReturnType<typeof vi.fn>;
    restPost: ReturnType<typeof vi.fn>;
    restGet: ReturnType<typeof vi.fn>;
  };
}

describe("tool registration", () => {
  it("registers all test tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);
    expect(tools.has("list_tests")).toBe(true);
    expect(tools.has("get_test")).toBe(true);
    expect(tools.has("create_test")).toBe(true);
    expect(tools.has("update_test")).toBe(true);
  });

  it("registers all test plan tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestPlanTools(server, client);
    expect(tools.has("list_test_plans")).toBe(true);
    expect(tools.has("get_test_plan")).toBe(true);
    expect(tools.has("create_test_plan")).toBe(true);
    expect(tools.has("add_tests_to_test_plan")).toBe(true);
  });

  it("registers all test execution tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestExecutionTools(server, client);
    expect(tools.has("list_test_executions")).toBe(true);
    expect(tools.has("get_test_execution")).toBe(true);
    expect(tools.has("create_test_execution")).toBe(true);
  });

  it("registers all test set tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestSetTools(server, client);
    expect(tools.has("list_test_sets")).toBe(true);
    expect(tools.has("get_test_set")).toBe(true);
  });

  it("registers test run tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestRunTools(server, client);
    expect(tools.has("update_test_run_status")).toBe(true);
  });

  it("registers all import tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerImportTools(server, client);
    expect(tools.has("import_execution_results")).toBe(true);
    expect(tools.has("import_cucumber_results")).toBe(true);
    expect(tools.has("import_junit_results")).toBe(true);
    expect(tools.has("import_testng_results")).toBe(true);
    expect(tools.has("import_nunit_results")).toBe(true);
    expect(tools.has("import_robot_results")).toBe(true);
    expect(tools.has("import_behave_results")).toBe(true);
    expect(tools.has("import_feature_file")).toBe(true);
  });

  it("registers export tools", () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerExportTools(server, client);
    expect(tools.has("export_cucumber_features")).toBe(true);
  });
});

describe("tool metadata", () => {
  it("gives every tool a title, description, input schema and annotations", () => {
    const { tools } = registerAll();
    expect(tools.size).toBe(33);
    for (const [name, { config }] of tools) {
      expect(config.title, name).toBeTruthy();
      expect(config.description, name).toBeTruthy();
      expect(config.inputSchema, name).toBeDefined();
      expect(config.annotations, name).toBeDefined();
      expect(config.annotations!.openWorldHint, name).toBe(true);
    }
  });

  it("marks exactly the list/get/export tools as read-only", () => {
    const { tools } = registerAll();
    for (const [name, { config }] of tools) {
      const readOnly = /^(list_|get_|export_)/.test(name);
      expect(config.annotations!.readOnlyHint, name).toBe(readOnly);
    }
  });

  it("marks tools that overwrite or reset data as destructive", () => {
    const { tools } = registerAll();
    for (const name of ["reset_test_run", "update_test_run_status", "update_test_run_step", "update_test_step", "import_execution_results"]) {
      expect(tools.get(name)!.config.annotations!.destructiveHint, name).toBe(true);
    }
    for (const name of ["create_test", "add_test_steps", "add_tests_to_test_set"]) {
      expect(tools.get(name)!.config.annotations!.destructiveHint, name).toBe(false);
    }
  });
});

describe("JQL escaping", () => {
  it("escapes quotes in project keys, labels and components", async () => {
    const { tools, client } = registerAll();
    client.graphql.mockResolvedValue({ getTests: { total: 0, results: [] } });

    await tools.get("list_tests")!.handler({
      project_key: 'OEP" OR project = "SECRET',
      labels: 'a"b',
      component: "C\\D",
      limit: 10,
    });

    const { jql } = client.graphql.mock.calls[0][1] as { jql: string };
    expect(jql).toBe(
      'project = "OEP\\" OR project = \\"SECRET" AND issuetype = "Test" AND labels in ("a\\"b") AND component = "C\\\\D"',
    );
  });

  it("escapes issue keys in key-in lookups", async () => {
    const { tools, client } = registerAll();
    client.graphql
      .mockResolvedValueOnce({ getTestSets: { results: [{ issueId: "s1" }] } })
      .mockResolvedValueOnce({ getTests: { results: [] } });

    await tools.get("add_tests_to_test_set")!.handler({
      test_set_key: "OEP-1",
      test_keys: ["OEP-2", 'OEP-3") OR ("1'],
    });

    const { jql } = client.graphql.mock.calls[1][1] as { jql: string };
    expect(jql).toBe('key in ("OEP-2", "OEP-3\\") OR (\\"1")');
  });
});

describe("list_tests handler", () => {
  it("returns formatted test list", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockResolvedValue({
      getTests: {
        total: 2,
        results: [
          {
            issueId: "1",
            jira: { key: "OEP-1", summary: "Login test", status: "Open", priority: "High" },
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

    const handler = tools.get("list_tests")!.handler;
    const result = await handler({ project_key: "OEP", limit: 50 });

    expect(result.content[0].text).toContain("Found 2 tests");
    expect(result.content[0].text).toContain("OEP-1");
    expect(result.content[0].text).toContain("Login test");
    expect(result.content[0].text).toContain("[Manual]");
    expect(result.content[0].text).toContain("OEP-2");
  });

  it("returns message when no tests found", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockResolvedValue({
      getTests: { total: 0, results: [] },
    });

    const handler = tools.get("list_tests")!.handler;
    const result = await handler({ project_key: "OEP", limit: 50 });
    expect(result.content[0].text).toBe("No tests found.");
    expect(result.isError).toBeUndefined();
  });

  it("builds JQL with labels and component", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockResolvedValue({
      getTests: { total: 0, results: [] },
    });

    const handler = tools.get("list_tests")!.handler;
    await handler({ project_key: "OEP", labels: "smoke, regression", component: "Auth", limit: 10 });

    const call = client.graphql.mock.calls[0];
    const variables = call[1] as { jql: string; limit: number };
    expect(variables.jql).toContain('labels in ("smoke", "regression")');
    expect(variables.jql).toContain('component = "Auth"');
    expect(variables.limit).toBe(10);
  });

  it("returns error on API failure", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockRejectedValue(new Error("Network error"));

    const handler = tools.get("list_tests")!.handler;
    const result = await handler({ project_key: "OEP", limit: 50 });
    expect(result.content[0].text).toBe("Error: Network error");
    expect(result.isError).toBe(true);
  });
});

describe("get_test handler", () => {
  it("returns detailed test with steps and preconditions", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockResolvedValue({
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

    const handler = tools.get("get_test")!.handler;
    const result = await handler({ test_key: "OEP-1" });
    const text = result.content[0].text;

    expect(text).toContain("# OEP-1: Login test");
    expect(text).toContain("**Type**: Manual");
    expect(text).toContain("**Assignee**: Alice");
    expect(text).toContain("## Test Steps (2)");
    expect(text).toContain("Open login page");
    expect(text).toContain("**Data**: user/pass");
    expect(text).toContain("## Preconditions");
    expect(text).toContain("OEP-100");
  });

  it("returns not found message", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestTools(server, client);

    client.graphql.mockResolvedValue({ getTests: { results: [] } });

    const handler = tools.get("get_test")!.handler;
    const result = await handler({ test_key: "OEP-999" });
    expect(result.content[0].text).toBe("Error: Test OEP-999 not found.");
    expect(result.isError).toBe(true);
  });
});

describe("update_test_run_status handler", () => {
  it("finds test run and updates status", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestRunTools(server, client);

    client.graphql
      .mockResolvedValueOnce({
        getTestExecutions: {
          results: [
            {
              issueId: "exec-1",
              testRuns: {
                results: [
                  { id: "run-1", test: { jira: { key: "OEP-1" } } },
                  { id: "run-2", test: { jira: { key: "OEP-2" } } },
                ],
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce(undefined); // updateTestRunStatus

    const handler = tools.get("update_test_run_status")!.handler;
    const result = await handler({
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      status: "PASSED",
    });

    expect(result.content[0].text).toContain("OEP-1");
    expect(result.content[0].text).toContain("PASSED");
    expect(client.graphql).toHaveBeenCalledTimes(2);
  });

  it("updates status and adds comment when provided", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestRunTools(server, client);

    client.graphql
      .mockResolvedValueOnce({
        getTestExecutions: {
          results: [
            {
              issueId: "exec-1",
              testRuns: {
                results: [{ id: "run-1", test: { jira: { key: "OEP-1" } } }],
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce(undefined) // updateTestRunStatus
      .mockResolvedValueOnce(undefined); // updateTestRunComment

    const handler = tools.get("update_test_run_status")!.handler;
    await handler({
      test_execution_key: "OEP-100",
      test_key: "OEP-1",
      status: "FAILED",
      comment: "Bug found",
    });

    expect(client.graphql).toHaveBeenCalledTimes(3);
    const commentCall = client.graphql.mock.calls[2];
    expect(commentCall[1]).toEqual({ id: "run-1", comment: "Bug found" });
  });

  it("returns not found when execution missing", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerTestRunTools(server, client);

    client.graphql.mockResolvedValue({
      getTestExecutions: { results: [] },
    });

    const handler = tools.get("update_test_run_status")!.handler;
    const result = await handler({
      test_execution_key: "OEP-999",
      test_key: "OEP-1",
      status: "PASSED",
    });
    expect(result.content[0].text).toContain("not found");
    expect(result.isError).toBe(true);
  });
});

describe("import tools handlers", () => {
  it("import_execution_results calls restPost and formats result", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerImportTools(server, client);

    client.restPost.mockResolvedValue({ testExecIssue: { key: "EXEC-1" } });

    const handler = tools.get("import_execution_results")!.handler;
    const result = await handler({ results_json: '{"tests":[]}' });

    expect(result.content[0].text).toContain("Import successful");
    expect(result.content[0].text).toContain("EXEC-1");
    expect(client.restPost).toHaveBeenCalledWith("/import/execution", '{"tests":[]}', undefined);
  });

  it("import_junit_results sends XML content type", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerImportTools(server, client);

    client.restPost.mockResolvedValue({ testExecIssue: { key: "EXEC-2" } });

    const handler = tools.get("import_junit_results")!.handler;
    await handler({ junit_xml: "<xml/>" });

    expect(client.restPost).toHaveBeenCalledWith(
      "/import/execution/junit",
      "<xml/>",
      "application/xml",
    );
  });

  it("import_feature_file includes project key in URL", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerImportTools(server, client);

    client.restPost.mockResolvedValue({ updatedOrCreatedTests: [] });

    const handler = tools.get("import_feature_file")!.handler;
    await handler({ project_key: "OEP", feature_content: "Feature: Login" });

    expect(client.restPost).toHaveBeenCalledWith(
      "/import/feature?projectKey=OEP",
      "Feature: Login",
      "text/plain",
    );
  });

  it("returns error on failure", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerImportTools(server, client);

    client.restPost.mockRejectedValue(new Error("Bad payload"));

    const handler = tools.get("import_execution_results")!.handler;
    const result = await handler({ results_json: "invalid" });
    expect(result.content[0].text).toBe("Error: Bad payload");
  });
});

describe("export_cucumber_features handler", () => {
  it("returns feature text directly", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerExportTools(server, client);

    client.restGet.mockResolvedValue("Feature: Login\n  Scenario: Valid login");

    const handler = tools.get("export_cucumber_features")!.handler;
    const result = await handler({});

    expect(result.content[0].text).toContain("Feature: Login");
    expect(client.restGet).toHaveBeenCalledWith("/export/cucumber");
  });

  it("appends test_keys as query param", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerExportTools(server, client);

    client.restGet.mockResolvedValue("Feature: Login");

    const handler = tools.get("export_cucumber_features")!.handler;
    await handler({ test_keys: "OEP-1,OEP-2" });

    expect(client.restGet).toHaveBeenCalledWith("/export/cucumber?keys=OEP-1%2COEP-2");
  });

  it("formats JSON response in code block", async () => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerExportTools(server, client);

    client.restGet.mockResolvedValue([{ keyword: "Feature", name: "Login" }]);

    const handler = tools.get("export_cucumber_features")!.handler;
    const result = await handler({});

    expect(result.content[0].text).toContain("```json");
    expect(result.content[0].text).toContain("Login");
  });
});
