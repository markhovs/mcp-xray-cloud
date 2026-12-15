# mcp-xray-cloud

[![CI](https://github.com/markhovs/mcp-xray-cloud/actions/workflows/ci.yml/badge.svg)](https://github.com/markhovs/mcp-xray-cloud/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-8A2BE2)](https://modelcontextprotocol.io/specification/2026-07-28)

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that connects AI assistants to [Xray Cloud](https://www.getxray.app/) for Jira test management.

Manage tests, test plans, executions, and import CI results — all through natural language via Claude or any MCP-compatible client.

Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and the [2026-07-28 MCP specification](https://modelcontextprotocol.io/specification/2026-07-28); clients still on the 2025 handshake are served by the same server. See [CHANGELOG.md](CHANGELOG.md) for what changed in 2.0.0. Forked from [remynln/mcp-xray-cloud](https://github.com/remynln/mcp-xray-cloud) and extended with manual-step authoring, run execution/results, evidence, and set/execution management.

## Features

55 tools covering the whole Xray Cloud authoring and execution loop:

| Category               | Tools                                                                                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Project**            | `get_project_settings`, `delete_xray_issue`                                                                                                                                                                                                           |
| **Tests**              | `list_tests`, `get_test`, `create_test`, `update_test`, `add_test_steps`, `update_test_step`, `remove_test_steps`                                                                                                                                     |
| **Preconditions**      | `list_preconditions`, `get_precondition`, `create_precondition`, `update_precondition`, `add_preconditions_to_test`, `remove_preconditions_from_test`                                                                                                 |
| **Repository folders** | `get_folder`, `create_folder`, `move_tests_to_folder`                                                                                                                                                                                                 |
| **Test Plans**         | `list_test_plans`, `get_test_plan`, `create_test_plan`, `add_tests_to_test_plan`, `remove_tests_from_test_plan`, `add_test_executions_to_test_plan`, `remove_test_executions_from_test_plan`                                                          |
| **Test Sets**          | `list_test_sets`, `get_test_set`, `create_test_set`, `add_tests_to_test_set`, `remove_tests_from_test_set`                                                                                                                                            |
| **Test Executions**    | `list_test_executions`, `get_test_execution`, `create_test_execution`, `add_tests_to_test_execution`, `remove_tests_from_test_execution`, `update_test_execution_environments`                                                                        |
| **Test Runs**          | `get_test_run`, `get_test_run_history`, `update_test_run_status`, `update_test_run_step`, `update_test_run`, `add_evidence_to_test_run`, `remove_evidence_from_test_run`, `add_defects_to_test_run`, `remove_defects_from_test_run`, `reset_test_run` |
| **Import Results**     | Xray JSON, Cucumber, JUnit, TestNG, NUnit, Robot Framework, Behave                                                                                                                                                                                    |
| **Import Features**    | Gherkin `.feature` files                                                                                                                                                                                                                              |
| **Export**             | Cucumber feature files                                                                                                                                                                                                                                |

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

| Variable                      | Required | Description                                                                                                                                                                                                              |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `XRAY_CLIENT_ID`              | Yes      | Xray Cloud API client ID                                                                                                                                                                                                 |
| `XRAY_CLIENT_SECRET`          | Yes      | Xray Cloud API client secret                                                                                                                                                                                             |
| `XRAY_BASE_URL`               | No       | Override API base URL (default: `https://xray.cloud.getxray.app`)                                                                                                                                                        |
| `XRAY_TIMEOUT_MS`             | No       | Per-request timeout in milliseconds (default: `60000`)                                                                                                                                                                   |
| `XRAY_EVIDENCE_ROOTS`         | No       | Folders `evidence_paths` may read from, separated by `:` (default: the system temp folders). Files elsewhere — and symlinks pointing elsewhere — are refused, so a steered tool call cannot upload arbitrary local files |
| `XRAY_LOOKUP_RETRY_DELAYS_MS` | No       | Backoff (comma-separated ms) for retrying key lookups that find nothing, to ride out Jira search-index lag right after an issue is created (default: `500,1000,2000,4000`; empty disables)                               |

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
- **Evidence files** — `evidence_paths` only reads regular files (up to 50 MB) under the allowed evidence folders (`XRAY_EVIDENCE_ROOTS`, default: system temp), resolving symlinks first. Write evidence there (e.g. `/tmp/…`) before attaching it.
- **Test types** — projects can rename and add Xray test types (e.g. "Manual Feature Test"). `create_test` / `update_test` take the type name as configured in the project, default to the project's default type, and still accept the stock names `Manual` / `Cucumber` / `Generic` (mapped by kind). Steps, Gherkin or unstructured content is checked against the type's kind.
- **Paging** — `list_*` tools and `get_test_run_history` take `limit` / `start` and return `total`, `start` and `nextStart` (null on the last page). `get_test_plan`, `get_test_set`, `get_test_execution` and `get_precondition` page their nested lists the same way (`tests_start`, `executions_start`, `runs_start`). Run lookups go straight to the run, so executions of any size work.
- **Filters** — list tools take a `project_key` and/or any `jql`; `list_tests` also filters by labels, component and repository folder.
- **Key lists** — every list of keys (or labels, environments, statuses) accepts a JSON array or a comma-separated string.
- **Progress** — multi-step tools (`add_test_steps`, `remove_test_steps`) send MCP progress notifications when the client asks for them.
- **Jira fields** — summary, description, labels, workflow status and issue links are Jira data, not Xray data; use a Jira tool (e.g. the Atlassian MCP server) for those.
- **Resilience** — key lookups retry briefly when Jira's search index has not caught up with a just-created issue; HTTP 429 rate limits are retried after the wait Xray asks for (up to 30 s).

### Project

- **get_project_settings** — Test types (and the default), run and step statuses, test environments, defect issue types
- **delete_xray_issue** — Permanently delete a test, precondition, plan, set or execution (the kind must match the key)

### Tests

- **list_tests** — Search by project, labels, component, repository folder and/or JQL, with paging
- **get_test** — Full details: type, steps, preconditions, folder, Gherkin/unstructured definition
- **create_test** — Create a test of any project test type, with steps or definition, folder and preconditions
- **update_test** — Change type, Gherkin/unstructured definition or folder (Jira fields are reported back as not applied)
- **add_test_steps** — Append steps, or insert them at a position
- **update_test_step** — Edit one step of a test definition
- **remove_test_steps** — Remove steps by number, or all steps

### Preconditions

- **list_preconditions** / **get_precondition** — Find preconditions; see their definition and the tests using them
- **create_precondition** / **update_precondition** — Create (optionally linked to tests) or change type, definition and folder
- **add_preconditions_to_test** / **remove_preconditions_from_test** — Link and unlink

### Repository folders

- **get_folder** — A folder's counts and subfolders (`/` for the root)
- **create_folder** — Create a folder, optionally moving tests into it
- **move_tests_to_folder** — Move tests into a folder

### Test Plans

- **list_test_plans** / **get_test_plan** — Plans with their tests and linked executions
- **create_test_plan** — Create a plan, optionally with tests
- **add_tests_to_test_plan** / **remove_tests_from_test_plan**
- **add_test_executions_to_test_plan** / **remove_test_executions_from_test_plan**

### Test Sets

- **list_test_sets** / **get_test_set**
- **create_test_set** — Create a set, optionally with tests
- **add_tests_to_test_set** / **remove_tests_from_test_set**

### Test Executions

- **list_test_executions** / **get_test_execution** — Executions with environments and runs
- **create_test_execution** — Create with tests and environments, optionally linked to a plan
- **add_tests_to_test_execution** / **remove_tests_from_test_execution** — Removing deletes those runs and their results
- **update_test_execution_environments** — Add/remove environments such as `CWP_STAGE`

### Test Runs

- **get_test_run** — Run id, status, timing, run- and step-level defects and evidence, each step's status and actual result
- **get_test_run_history** — A test's runs across executions, filterable by status, executions or plan
- **update_test_run_status** — Set the overall status (and comment)
- **update_test_run_step** — Set a step's status, comment, actual result, defects and evidence
- **update_test_run** — Run-level comment, assignee, executor, start/finish times
- **add_evidence_to_test_run** / **remove_evidence_from_test_run** — Run- or step-level evidence, by id or filename
- **add_defects_to_test_run** / **remove_defects_from_test_run** — Run- or step-level defect links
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
├── lookups.ts             # Key → issueId resolution, project test types, index-lag retries
├── helpers.ts             # Result/formatting helpers, JQL escaping, annotation presets
├── tools/
│   ├── project.ts         # Project settings, delete
│   ├── tests.ts           # Tests and their manual steps
│   ├── preconditions.ts   # Preconditions
│   ├── folders.ts         # Test repository folders
│   ├── test-plans.ts      # Test plans
│   ├── test-executions.ts # Test executions
│   ├── test-sets.ts       # Test sets
│   ├── test-runs.ts       # Run status, step results, evidence, defects, reset
│   ├── imports.ts         # Result imports (JSON, XML, Gherkin)
│   ├── exports.ts         # Feature export
│   └── shared.ts          # Shared schemas, list/membership helpers
└── __tests__/             # Contract test for every tool, unit tests (real MCP client, in-process,
                           # schema-validated GraphQL) and a stdio e2e test
```

## Development

```bash
npm run check      # typecheck + lint + build + tests (what CI runs)
npm run lint:fix   # Biome lint + format, applying safe fixes
npm run inspect    # open the MCP Inspector against dist/

# Against a real Xray Cloud tenant (needs XRAY_CLIENT_ID / XRAY_CLIENT_SECRET):
npm run test:live -- PROJ   # end-to-end smoke test of every tool family; creates and then deletes its own issues and folder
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
