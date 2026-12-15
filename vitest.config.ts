import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "packages/*/src/**/*.test.ts"],
    exclude: ["tests/e2e/**", "tests/bench/**"],
    // Integration tests drive real workerd isolates and D1; shared CI runners can
    // take several seconds for the larger quota and fan-out cases.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["packages/*/src/**/*.ts"],
      // Every access decision goes through core, so no branch may go untested.
      thresholds: { "packages/core/src/**": { 100: true } },
    },
  },
});
