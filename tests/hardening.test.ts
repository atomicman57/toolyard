import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withDownstream } from "../packages/proxy/src/index";
import fake from "../packages/testkit/src/fake-http";
import { registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
let registry: DurableObjectNamespace;
beforeAll(async () => {
  sandbox = await registryHarness({ grantDefaultAgent: true });
  registry = (await sandbox.mf.getDurableObjectNamespace(
    "REGISTRY",
    "isolate-a",
  )) as unknown as DurableObjectNamespace;
}, 30_000);
afterAll(() => sandbox?.dispose());
it("enforces a deployment-wide per-server cap, then releases a slot", async () => {
  const stub = registry.get(registry.idFromName("workspace-a"));
  const lease = (body: object) =>
    stub.fetch("https://registry/leases", {
      method: "POST",
      body: JSON.stringify(body),
    });
  const slots = await Promise.all(
    Array.from({ length: 10 }, () => lease({ serverId: "fake" })),
  );
  expect(slots.filter((s) => s.status === 200)).toHaveLength(8);
  expect(slots.filter((s) => s.status === 429)).toHaveLength(2);
  const first = (await slots.find((s) => s.status === 200)?.json()) as {
    id: string;
  };
  await lease({ serverId: "fake", release: first.id });
  expect((await lease({ serverId: "fake" })).status).toBe(200);
  expect((await sandbox.admin("/leases", { serverId: "fake" })).status).toBe(
    404,
  );
});
it("charges the per-tool budget and fails closed on its absence", async () => {
  const call = (header: string) =>
    sandbox.request("/mcp", {
      method: "POST",
      headers: { [header]: "TOOL_LIMITER" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "demo__echo", arguments: { message: "synthetic" } },
      }),
    });
  expect((await call("x-test-limited")).status).toBe(429);
  expect((await call("x-test-missing-limiter")).status).toBe(503);
});
it("validates downstream structured output with the official SDK", async () => {
  const options = {
    url: "https://fake.example/invalid-output",
    credential: {
      header: "Authorization",
      value: "Bearer fake-downstream-credential",
    },
    signal: AbortSignal.timeout(5000),
    egress: {
      resolve: async () => ["93.184.216.34"],
      fetch: async (request: Request) => fake.fetch(request),
    },
  };
  await expect(
    withDownstream(options, async (remote) => {
      await remote.list();
      return remote.call("bad", {});
    }),
  ).rejects.toThrow("Downstream unavailable");
});
