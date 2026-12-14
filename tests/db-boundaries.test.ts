import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// Keep the lint implementation executable without a TypeScript loader in CI.
const require = createRequire(import.meta.url);
const { violations } = require("../scripts/check-db-boundaries.mjs") as {
  violations(source: string, filename: string): string[];
};
describe("database boundary lint", () => {
  it.each([
    'import { drizzle as unsafe } from "drizzle-orm/d1";',
    'const sql = await import("drizzle-orm");',
    'import { servers } from "../../packages/db/src/schema";',
    'export { servers } from "../../packages/db/src/schema";',
    'const sql = require("node:sqlite");',
  ])("rejects database access outside repositories: %s", (source) => {
    expect(
      violations(source, "apps/gateway/src/handler.ts").length,
    ).toBeGreaterThan(0);
  });
  it("permits unrelated methods and string values", () => {
    expect(
      violations(
        'map.delete("key"); hash.update("data"); const text = "drizzle-orm";',
        "handler.ts",
      ),
    ).toEqual([]);
  });
  it("permits scoped repository calls", () => {
    expect(
      violations(
        'import { repositories } from "@toolyard/db"; await repo.servers.list();',
        "handler.ts",
      ),
    ).toEqual([]);
  });
});
