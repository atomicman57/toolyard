import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import production from "../apps/gateway/src/index";

const source = new URL("../apps/gateway/src/", import.meta.url);

/** The production Worker entry must refuse traffic until it is composed with the
 * owner's core (#2) and a PinnedEgress adapter that passes `checkPinnedEgress`
 * from @toolyard/testkit (docs/adr/0003-pinned-egress-adapter.md). Whoever wires
 * either one must replace this tripwire with a test of the composed entry and a
 * harness run of that exact adapter, in the same change.
 */
describe("production gateway entry", () => {
  it("pins the deploy entry and validates its bundle in CI", async () => {
    const config = await readFile(
      new URL("../apps/gateway/wrangler.jsonc", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(config.replace(/^\s*\/\/.*$/gm, "")).main).toBe(
      "src/index.ts",
    );
    const ci = await readFile(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    );
    expect(ci).toContain(
      "pnpm exec wrangler deploy --dry-run --config apps/gateway/wrangler.jsonc",
    );
  });
  it("answers every request with 503 no-store, ignoring the request", async () => {
    // The handler takes no arguments, so no method, path or header can reach code.
    expect(production.fetch.length).toBe(0);
    const response = await production.fetch();
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "core_contract_unavailable",
    });
  });
  it("is not composed with an egress adapter or the gateway factory yet", async () => {
    const entry = await readFile(new URL("index.ts", source), "utf8");
    expect(entry).not.toMatch(/createGateway\s*\(/);
    expect(entry).not.toMatch(/\begress\s*:/);
    for (const file of await readdir(source))
      expect(await readFile(new URL(file, source), "utf8")).not.toContain(
        "cloudflare:sockets",
      );
  });
});
