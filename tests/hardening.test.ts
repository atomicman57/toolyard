import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import { LIMITS } from "../packages/db/src/index";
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
  const take = (agentId: string) => lease({ serverId: "fake", agentId });
  const burst = async (agentId: string) => {
    const slots = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const response = await take(agentId);
        return {
          status: response.status,
          body: (await response.json()) as { id?: string; error?: string },
        };
      }),
    );
    expect(slots.filter((s) => s.status === 200)).toHaveLength(
      LIMITS.callsPerServerPerAgent,
    );
    return slots;
  };
  // One agent can't take the whole server.
  const noisy = await burst("noisy");
  expect(noisy.find((s) => s.status === 429)?.body.error).toBe("agent_busy");
  await burst("other");
  const full = await take("third");
  expect(full.status).toBe(429);
  expect(await full.json()).toEqual({ error: "server_busy" });
  const held = noisy.find((s) => s.status === 200)?.body.id;
  await lease({ serverId: "fake", release: held });
  expect((await take("third")).status).toBe(200);
  expect((await lease({ serverId: "fake" })).status).toBe(400);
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
