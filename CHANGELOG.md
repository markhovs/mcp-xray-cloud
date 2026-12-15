# Changelog

## 2.0.0 — 2026-12-15

Fork of [remynln/mcp-xray-cloud](https://github.com/remynln/mcp-xray-cloud) 1.0.0, rebuilt on current MCP standards and verified against a live Xray Cloud tenant.

### Breaking

- Requires Node.js 22 or newer.
- Built on MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and the 2026-07-28 protocol. Clients on the 2025 handshake are still served.
- Tool failures are `isError` results whose text no longer starts with `Error: `.
- `create_test` and `update_test` take the project's configured test type names. The stock names `Manual`, `Cucumber` and `Generic` are mapped by kind.
- `create_test_execution` fails on an unknown `test_plan_key`, or when none of `test_keys` exist, instead of creating the execution without them.
- `evidence_paths` only reads files under the allowed evidence folders (the system temp folders by default; `XRAY_EVIDENCE_ROOTS`).
- Structured results of the add-members tools use `addedIssueIds`. Nested lists report `testsPage`, `runsPage` and `testExecutionsPage`.

### Added

- Structured JSON output (`outputSchema` / `structuredContent`) and MCP tool annotations on every tool.
- 22 new tools, 55 in total:
  - preconditions
  - test repository folders
  - test run history across executions
  - removing steps, tests, executions, defects and evidence
  - `create_test_set`
  - execution environments
  - project settings
  - `delete_xray_issue`
- Paging on all list tools and nested lists. Run lookups no longer stop at the first 100 runs of an execution.
- JQL filters on all list tools, and repository-folder filters on `list_tests`.
- Inserting test steps at a position; Gherkin and unstructured definitions in `update_test`.
- MCP progress notifications on multi-step tools; cancelling a call aborts its Xray requests.
- Retries through Jira search-index lag and HTTP 429 rate limits; request timeout (`XRAY_TIMEOUT_MS`).
- `npm run test:live` (end-to-end smoke test against a tenant) and `npm run schema:update`.

### Fixed

These bugs date from 1.0.0 and were found by running against a real tenant:

- `create_test` declared a non-existent GraphQL input type.
- `create_test_plan` sent Jira fields without the `fields` wrapper.
- `create_test_execution` passed a non-existent `testPlanId` argument.
- `update_test` selected a field that `updateTestType` does not return.
- `update_test_run` sent timestamps with milliseconds, which Xray rejects.
- User input interpolated into JQL is now escaped.

### Development

- TypeScript 7, Biome, Vitest 5. CI runs on Node 22, 24 and 26 with SHA-pinned actions; Dependabot is enabled.
- Every GraphQL document is validated against Xray's real schema (`schema/xray.graphql`).
- A contract test runs every tool against a schema-shaped fake.
