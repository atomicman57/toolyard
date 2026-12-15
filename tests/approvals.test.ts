import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApprovalView,
  approvalRequest,
  requireApproval,
} from "../apps/gateway/src/approvals";
import { LIMITS } from "../packages/db/src/index";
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
  exposed: "demo__echo",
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

it("caps concurrent pending requests by agent and workspace, preserving retries", async () => {
  const workspace = "quota-test";
  const first = input();
  const responses = await Promise.all(
    Array.from({ length: LIMITS.pendingApprovalsPerAgent + 4 }, (_, i) =>
      approvalRequest(
        namespace,
        workspace,
        "/request",
        i === 0 ? first : input(),
      ),
    ),
  );
  expect(responses.filter((r) => r.status === 200)).toHaveLength(
    LIMITS.pendingApprovalsPerAgent,
  );
  expect(responses.filter((r) => r.status === 429)).toHaveLength(4);
  const accepted = await approvalRequest(
    namespace,
    workspace,
    "/request",
    first,
  );
  expect(accepted.status).toBe(200);
  const record = (await accepted.json()) as ApprovalView;
  for (
    let i = 1;
    i < LIMITS.pendingApprovalsPerWorkspace / LIMITS.pendingApprovalsPerAgent;
    i++
  ) {
    for (let j = 0; j < LIMITS.pendingApprovalsPerAgent; j++)
      expect(
        (
          await approvalRequest(namespace, workspace, "/request", {
            ...input(),
            agentId: `agent-${i}`,
          })
        ).status,
      ).toBe(200);
  }
  const full = await approvalRequest(namespace, workspace, "/request", {
    ...input(),
    agentId: "another",
  });
  expect(full.status).toBe(429);
  expect(await full.json()).toEqual({ error: "pending_approval_limit" });
  await approvalRequest(namespace, workspace, `/${record.id}/denied`, {});
  expect(
    (
      await approvalRequest(namespace, workspace, "/request", {
        ...input(),
        agentId: "another",
      })
    ).status,
  ).toBe(200);
});
it("lists pending only by default, newest first, and filters terminal status", async () => {
  const create = async () =>
    (await (
      await approvalRequest(namespace, "quota-list", "/request", input())
    ).json()) as ApprovalView;
  const first = await create();
  const second = await create();
  await approvalRequest(namespace, "quota-list", `/${first.id}/denied`, {});
  const response = await approvalRequest(namespace, "quota-list", "/");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    approvals: [{ id: second.id }],
  });
  expect(
    await (
      await approvalRequest(namespace, "quota-list", "/?status=denied")
    ).json(),
  ).toMatchObject({ approvals: [{ id: first.id }] });
  const third = await create();
  expect(
    await (await approvalRequest(namespace, "quota-list", "/")).json(),
  ).toMatchObject({ approvals: [{ id: third.id }, { id: second.id }] });
  // A cursor stays valid after its approval is decided.
  await approvalRequest(namespace, "quota-list", `/${third.id}/approved`, {});
  expect(
    await (
      await approvalRequest(namespace, "quota-list", `/?after=${third.id}`)
    ).json(),
  ).toMatchObject({ approvals: [{ id: second.id }], next: null });
  expect(
    (await approvalRequest(namespace, "quota-list", "/?status=other")).status,
  ).toBe(400);
});
it("purges expired records and their events after retention", async () => {
  const created = (await (
    await approvalRequest(namespace, "retention", "/request", input())
  ).json()) as ApprovalView;
  await expect
    .poll(
      async () =>
        (await approvalRequest(namespace, "retention", `/${created.id}`))
          .status,
      { timeout: 5000, interval: 100 },
    )
    .toBe(404);
  await expect
    .poll(
      async () =>
        await (await approvalRequest(namespace, "retention", "/events")).json(),
      { timeout: 5000, interval: 100 },
    )
    .toEqual({ events: [], next: null });
});
it("re-authorizes before consuming an approved decision", async () => {
  const value = input();
  const record = (await (
    await approvalRequest(namespace, "workspace-a", "/request", value)
  ).json()) as ApprovalView;
  await approvalRequest(namespace, "workspace-a", `/${record.id}/approved`, {});
  await expect(
    requireApproval(
      namespace,
      "workspace-a",
      value,
      new AbortController().signal,
      0,
      async () => {
        throw new Error("revoked");
      },
    ),
  ).rejects.toThrow("revoked");
  expect(
    await (
      await approvalRequest(namespace, "workspace-a", `/${record.id}`)
    ).json(),
  ).toMatchObject({ status: "approved" });
});
