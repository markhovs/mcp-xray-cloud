# mcp-xray-cloud

[![CI](https://github.com/markhovs/mcp-xray-cloud/actions/workflows/ci.yml/badge.svg)](https://github.com/markhovs/mcp-xray-cloud/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-8A2BE2)](https://modelcontextprotocol.io/specification/2026-07-28)

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that connects AI assistants to [Xray Cloud](https://www.getxray.app/) for Jira test management.

Manage tests, test plans, executions, and import CI results — all through natural language via Claude or any MCP-compatible client.

Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and the [2026-07-28 MCP specification](https://modelcontextprotocol.io/specification/2026-07-28); clients still on the 2025 handshake are served by the same server. Forked from [remynln/mcp-xray-cloud](https://github.com/remynln/mcp-xray-cloud) and extended with manual-step authoring, run execution/results, evidence, and set/execution management.

## Features

| Category            | Tools                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Tests**           | `list_tests`, `get_test`, `create_test`, `update_test`, `add_test_steps`, `update_test_step`                                                                 |
| **Test Plans**      | `list_test_plans`, `get_test_plan`, `create_test_plan`, `add_tests_to_test_plan`                                                                             |
| **Test Executions** | `list_test_executions`, `get_test_execution`, `create_test_execution`, `add_tests_to_test_execution`                                                         |
| **Test Sets**       | `list_test_sets`, `get_test_set`, `add_tests_to_test_set`                                                                                                    |
| **Test Runs**       | `get_test_run`, `update_test_run_status`, `update_test_run_step`, `update_test_run`, `add_evidence_to_test_run`, `add_defects_to_test_run`, `reset_test_run` |
| **Import Results**  | Xray JSON, Cucumber, JUnit, TestNG, NUnit, Robot Framework, Behave                                                                                           |
| **Import Features** | Gherkin `.feature` files                                                                                                                                     |
| **Export**          | Cucumber feature files                                                                                                                                       |

## Quick Start

```bash
git clone https://github.com/markhovs/mcp-xray-cloud.git
cd mcp-xray-cloud
npm install
npm run build
```

## Prerequisites

- Node.js 22+ (see `.nvmrc`)
- An Xray Cloud API key pair ([how to generate](https://docs.getxray.app/display/XRAYCLOUD/Global+Settings%3A+API+Keys))

## Configuration

Set these environment variables:

| Variable                      | Required | Description                                                                                                                                                                                |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `XRAY_CLIENT_ID`              | Yes      | Xray Cloud API client ID                                                                                                                                                                   |
| `XRAY_CLIENT_SECRET`          | Yes      | Xray Cloud API client secret                                                                                                                                                               |
| `XRAY_BASE_URL`               | No       | Override API base URL (default: `https://xray.cloud.getxray.app`)                                                                                                                          |
| `XRAY_TIMEOUT_MS`             | No       | Per-request timeout in milliseconds (default: `60000`)                                                                                                                                     |
| `XRAY_LOOKUP_RETRY_DELAYS_MS` | No       | Backoff (comma-separated ms) for retrying key lookups that find nothing, to ride out Jira search-index lag right after an issue is created (default: `500,1000,2000,4000`; empty disables) |

## Usage with Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "xray": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-xray-cloud/dist/index.js"],
      "env": {
        "XRAY_CLIENT_ID": "your-client-id",
        "XRAY_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

## Usage with Claude Code

```bash
claude mcp add xray \
  -e XRAY_CLIENT_ID=your-client-id \
  -e XRAY_CLIENT_SECRET=your-client-secret \
  -- node /absolute/path/to/mcp-xray-cloud/dist/index.js
```

## Tool Reference

Conventions shared by every tool:

- **Structured output** — each tool declares an `outputSchema` and returns typed JSON in `structuredContent` (run ids, step ids, statuses, created keys, warnings, …) alongside a markdown rendering in `content`. Agents should read `structuredContent`; the markdown is for humans.
- **Annotations** — every tool declares MCP tool annotations: `list_*`, `get_*` and `export_*` are read-only; tools that overwrite or reset existing data (`update_*`, `reset_test_run`, imports) are marked destructive, so clients can ask for confirmation before running them.
- **Errors** — failures (API errors, unknown keys, invalid input, unreadable evidence files) come back as tool results with `isError: true` and a readable message. Lookups and local file reads happen before any write, so a bad key or path fails without side effects.
- **Cancellation** — cancelling a tool call aborts its in-flight Xray requests.
- **Test types** — projects can rename and add Xray test types (e.g. "Manual Feature Test"). `create_test` / `update_test` take the type name as configured in the project, default to the project's default type, and still accept the stock names `Manual` / `Cucumber` / `Generic` (mapped by kind). Steps, Gherkin or unstructured content is checked against the type's kind.
- **Resilience** — key lookups retry briefly when Jira's search index has not caught up with a just-created issue; HTTP 429 rate limits are retried after the wait Xray asks for (up to 30 s).

### Tests

- **list_tests** — List tests with JQL filtering by project, labels, and component
- **get_test** — Get full test details including steps and preconditions
- **create_test** — Create Manual, Cucumber, or Generic tests
- **update_test** — Update test type (Jira field updates require Jira REST API credentials)
- **add_test_steps** — Append manual steps (Action/Data/Expected) to a Manual test
- **update_test_step** — Edit one step of a test definition

### Test Plans

- **list_test_plans** — List test plans in a project
- **get_test_plan** — Get test plan details with associated tests
- **create_test_plan** — Create a new test plan
- **add_tests_to_test_plan** — Associate tests with a test plan

### Test Executions

- **list_test_executions** — List test executions in a project
- **get_test_execution** — Get execution details with test run statuses
- **create_test_execution** — Create an execution, optionally linked to a test plan and pre-filled with tests
- **add_tests_to_test_execution** — Add existing tests to an execution (creates their runs)

### Test Sets

- **list_test_sets** — List test sets in a project
- **get_test_set** — Get test set details with associated tests
- **add_tests_to_test_set** — Associate tests with a test set

### Test Runs

- **get_test_run** — Get a run's id, overall status, and per-step status/actual results
- **update_test_run_status** — Set a test run to PASSED, FAILED, TODO, EXECUTING, or ABORTED
- **update_test_run_step** — Set a step's status, comment, actual result, defects, and evidence
- **update_test_run** — Set run-level comment, assignee, executor, and start/finish times
- **add_evidence_to_test_run** — Attach run-level evidence (base64 or local file paths)
- **add_defects_to_test_run** — Link defects to the whole run
- **reset_test_run** — Re-sync a run's steps with the current test definition (clears entered results)

### Import Results

- **import_execution_results** — Xray JSON format
- **import_cucumber_results** — Cucumber JSON
- **import_junit_results** — JUnit XML
- **import_testng_results** — TestNG XML
- **import_nunit_results** — NUnit XML
- **import_robot_results** — Robot Framework XML
- **import_behave_results** — Behave JSON
- **import_feature_file** — Gherkin `.feature` file

### Export

- **export_cucumber_features** — Export Cucumber feature files from Xray tests

## Project Structure

```
src/
├── index.ts               # stdio entry point (serveStdio)
├── server.ts              # McpServer factory: registers all tools
├── client.ts              # Xray Cloud API client (auth, GraphQL, REST, timeouts, cancellation)
├── lookups.ts             # Issue key → issueId resolution
├── helpers.ts             # Result/formatting helpers, JQL escaping, annotation presets
├── tools/
│   ├── tests.ts           # Tests and their manual steps
│   ├── test-plans.ts      # Test plans
│   ├── test-executions.ts # Test executions
│   ├── test-sets.ts       # Test sets
│   ├── test-runs.ts       # Run status, step results, evidence, defects, reset
│   ├── imports.ts         # Result imports (JSON, XML, Gherkin)
│   ├── exports.ts         # Feature export
│   └── shared.ts          # Shared output schemas
└── __tests__/             # Unit tests (real MCP client, in-process) + stdio e2e test
```

## Development

```bash
npm run check      # typecheck + lint + build + tests (what CI runs)
npm run lint:fix   # Biome lint + format, applying safe fixes
npm run inspect    # open the MCP Inspector against dist/

# Against a real Xray Cloud tenant (needs XRAY_CLIENT_ID / XRAY_CLIENT_SECRET):
npm run test:live -- PROJ   # end-to-end smoke test; creates and then deletes a test, plan, set and execution
npm run schema:update       # refresh schema/xray.graphql by introspection
```

Tests drive the real server through a real MCP client, both on the 2026-07-28 protocol and the 2025 handshake. Every GraphQL document the server sends — in tests and statically across `src/` — is validated against Xray's real schema (`schema/xray.graphql`), so a wrong field, argument or input type fails the unit tests instead of the live API. The stdio end-to-end test runs against `dist/`, so build first (`npm run check` does).

## Contributing

1. Fork the repo
2. Create a feature branch (`git checkout -b feat/my-feature`)
3. Run `npm run check`
4. Commit your changes
5. Open a pull request

## License

[MIT](LICENSE)
