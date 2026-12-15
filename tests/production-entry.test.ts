import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import production from "../apps/gateway/src/index";

const source = new URL("../apps/gateway/src/", import.meta.url);

/** The production Worker entry must refuse traffic until it is composed with
 * OAuth (#3), approvals (#4) and a PinnedEgress adapter that passes `checkPinnedEgress`
 * from @toolyard/testkit (docs/adr/0003-pinned-egress-adapter.md). Whoever wires
 * any of them must replace this tripwire with a test of the composed entry and a
 * harness run of that exact adapter, in the same change.
 */
describe("production gateway entry", () => {
  describe("the bundle wrangler would deploy", () => {
    let output = "";
    let outdir = "";
    let mf: Miniflare | undefined;
    beforeAll(async () => {
      outdir = await mkdtemp(join(tmpdir(), "toolyard-dry-run-"));
      // The exact command CI and the owner run. --dry-run bundles and prints the
      // bindings; it contacts no account and uploads nothing.
      const result = await promisify(execFile)(
        fileURLToPath(
          new URL("../node_modules/.bin/wrangler", import.meta.url),
        ),
        [
          "deploy",
          "--dry-run",
          "--config",
          fileURLToPath(
            new URL("../apps/gateway/wrangler.jsonc", import.meta.url),
          ),
          "--outdir",
          outdir,
        ],
        {
          env: {
            PATH: process.env["PATH"],
            HOME: outdir,
            NO_COLOR: "1",
            WRANGLER_SEND_METRICS: "false",
          },
        },
      );
      output = result.stdout;
      mf = new Miniflare({
        workers: [
          {
            config: {
              name: "production",
              compatibilityDate: "2026-12-01",
              compatibilityFlags: ["nodejs_als"],
              manifest: {
                mainModule: "index.js",
                modules: {
                  "index.js": {
                    type: "esm",
                    contents: await readFile(join(outdir, "index.js"), "utf8"),
                  },
                },
              },
              exports: {
                RegistryCoordinator: {
                  type: "durable-object",
                  storage: "sqlite",
                },
              },
            },
          },
        ],
      });
    }, 60_000);
    afterAll(async () => {
      await mf?.dispose();
      await rm(outdir, { recursive: true, force: true });
    });
    it("binds the registry, database and all three rate limiters", () => {
      expect(output).toContain("--dry-run: exiting now.");
      for (const binding of [
        /env\.REGISTRY \(RegistryCoordinator\)\s+Durable Object/,
        /env\.DB \(toolyard\)\s+D1 Database/,
        /env\.CLIENT_LIMITER \(600 requests\/60s\)\s+Rate Limit/,
        /env\.AUTH_LIMITER \(10 requests\/60s\)\s+Rate Limit/,
        /env\.AGENT_LIMITER \(300 requests\/60s\)\s+Rate Limit/,
      ])
        expect(output).toMatch(binding);
    });
    it.each(["/", "/mcp", "/admin/servers"])(
      "answers 503 no-store on %s in workerd",
      async (path) => {
        const worker = await mf?.getWorker("production");
        const response = await worker?.fetch(`https://gateway.test${path}`, {
          method: "POST",
          headers: { Authorization: "Bearer synthetic" },
        });
        expect(response?.status).toBe(503);
        expect(response?.headers.get("Cache-Control")).toBe("no-store");
        expect(await response?.json()).toEqual({
          error: "core_contract_unavailable",
        });
      },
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
