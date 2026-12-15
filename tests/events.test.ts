import type {
  DurableObjectNamespace,
  MessageBatch,
} from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import { consumeEvents, type GatewayEvent } from "../apps/gateway/src/events";
import { registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
let registry: DurableObjectNamespace;
beforeAll(async () => {
  sandbox = await registryHarness();
  registry = (await sandbox.mf.getDurableObjectNamespace(
    "REGISTRY",
    "isolate-a",
  )) as unknown as DurableObjectNamespace;
}, 30_000);
afterAll(() => sandbox?.dispose());
it("journals redelivered events once, retries failed exports and signs approval notifications", async () => {
  const body: GatewayEvent = {
    workspaceId: "workspace-a",
    event: {
      id: "approval-1:pending",
      at: 1,
      kind: "approval",
      agentId: "agent",
      tool: "demo__echo",
      argsHash: "a".repeat(64),
      status: "pending",
      approvalId: "a".repeat(64),
    },
  };
  let ack = 0;
  let retry = 0;
  let status = 503;
  const requests: Request[] = [];
  const batch = {
    messages: [{ body, ack: () => ack++, retry: () => retry++ }],
  } as unknown as MessageBatch<GatewayEvent>;
  const egress = {
    resolve: async () => ["93.184.216.34"],
    fetch: async (request: Request) => {
      requests.push(request);
      return new Response(null, { status });
    },
  };
  const env = {
    REGISTRY: registry,
    APPROVAL_WEBHOOK_URL: "https://hook.example/notify",
    APPROVAL_WEBHOOK_SECRET: "synthetic-signing-key",
  };
  await consumeEvents(batch, env, egress);
  expect(retry).toBe(1);
  expect(ack).toBe(0);
  status = 204;
  await consumeEvents(batch, env, egress);
  await consumeEvents(batch, env, egress);
  expect(ack).toBe(2);
  const journal = (await (
    await sandbox.admin("/audit", undefined, "GET")
  ).json()) as { rows: unknown[] };
  expect(journal.rows).toHaveLength(1);
  expect(requests[0]?.headers.get("webhook-id")).toBe(body.event.id);
  expect(requests[0]?.headers.get("webhook-signature")).toMatch(/^v1,/);
  // Altering an existing event ID must fail instead of silently replacing history.
  body.event.status = "denied";
  await consumeEvents(batch, env, egress);
  expect(retry).toBe(2);
});
it("keeps the journal workspace-scoped", async () => {
  const rows = (await (
    await sandbox.admin("/audit", undefined, "GET")
  ).json()) as { rows: unknown[] };
  expect(rows.rows).toHaveLength(1);
  const response = await registry
    .get(registry.idFromName("workspace-b"))
    .fetch("https://registry/audit");
  expect(await response.json()).toEqual({ rows: [], next: null });
});

it("matches HookRelay's public Standard Webhooks signing vector", async () => {
  const { webhookHeaders } = await import("../apps/gateway/src/events");
  // Public standard-webhooks/libraries v1.4.2 vector, also exercised by
  // HookRelay internal/webhook/signature_test.go. This is not a real credential.
  const secret = ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join("_");
  const headers = await webhookHeaders(
    secret,
    "msg_p5jXN8AQM9LWM0D4loKWxJek",
    1614265330,
    '{"test": 2432232314}',
  );
  expect(headers["webhook-signature"]).toBe(
    "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  );
  for (const malformed of ["", "whsec_", "whsec_!!", "whsec_YQ="])
    await expect(webhookHeaders(malformed, "test", 1, "{}")).rejects.toThrow(
      "Invalid webhook signing key",
    );
});
