import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Lookups retry through Jira index lag in production; unit tests use canned responses.
    env: { XRAY_LOOKUP_RETRY_DELAYS_MS: "" },
    coverage: { include: ["src/**/*.ts"], exclude: ["src/__tests__/**"] },
  },
});
