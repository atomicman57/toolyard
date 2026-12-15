import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApprovalView,
  approvalRequest,
  requireApproval,
} from "../apps/gateway/src/approvals";
import { registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
let namespace: DurableObjectNamespace;
beforeAll(async () => {
  sandbox = await registryHarness({ approvals: true });
  namespace = (await sandbox.mf.getDurableObjectNamespace(
    "APPROVALS",
    "isolate-a",
  )) as unknown as DurableObjectNamespace;
}, 30_000);
afterAll(() => sandbox?.dispose());
const input = () => ({
  agentId: "agent",
  serverId: "server",
  tool: "echo",
  fingerprint: "a".repeat(64),
  args: { message: "synthetic" },
  operationId: crypto.randomUUID(),
});
it("holds a pending request and wakes after approval", async () => {
  const value = input();
  const created = (await (
    await approvalRequest(namespace, "workspace-a", "/request", value)
  ).json()) as ApprovalView;
  const waiting = requireApproval(
    namespace,
    "workspace-a",
    value,
    AbortSignal.timeout(5000),
    1000,
  );
  await approvalRequest(
    namespace,
    "workspace-a",
    `/${created.id}/approved`,
    {},
  );
  expect(await waiting).toBeUndefined();
});
it("ends a hold on caller cancellation without consuming", async () => {
  const value = input();
  const abort = new AbortController();
  const waiting = requireApproval(
    namespace,
    "workspace-a",
    value,
    abort.signal,
    1000,
  );
  setTimeout(() => abort.abort(), 30);
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  const created = (await (
    await approvalRequest(namespace, "workspace-a", "/request", value)
  ).json()) as ApprovalView;
  expect(created.status).toBe("pending");
});
it("never claims an approved record after its deadline", async () => {
  const created = (await (
    await approvalRequest(namespace, "workspace-a", "/request", input())
  ).json()) as ApprovalView;
  await approvalRequest(
    namespace,
    "workspace-a",
    `/${created.id}/approved`,
    {},
  );
  await expect
    .poll(
      async () =>
        (
          (await (
            await approvalRequest(namespace, "workspace-a", `/${created.id}`)
          ).json()) as ApprovalView
        ).status,
      { timeout: 4000, interval: 200 },
    )
    .toBe("expired");
  const claimed = await (
    await approvalRequest(
      namespace,
      "workspace-a",
      `/${created.id}/consume`,
      {},
    )
  ).json();
  expect(claimed).toMatchObject({ status: "expired", claimed: false });
});
it("scopes approvals and encrypted arguments to one workspace", async () => {
  const created = (await (
    await approvalRequest(namespace, "workspace-a", "/request", input())
  ).json()) as ApprovalView;
  expect(
    (
      await approvalRequest(
        namespace,
        "workspace-b",
        `/${created.id}/approved`,
        {},
      )
    ).status,
  ).toBe(404);
  const bad = await approvalRequest(namespace, "workspace-a", "/request", {
    ...input(),
    fingerprint: "bad",
  });
  expect(bad.status).toBe(400);
});
