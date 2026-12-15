import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApprovalView } from "../../apps/gateway/src/approvals";
import { LIMITS } from "../../packages/db/src/index";
import { e2eSandbox } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
beforeAll(async () => {
  gateway = await e2eSandbox({ approvals: true });
  await gateway.approveTools();
}, 30_000);
afterAll(() => gateway?.dispose());
async function scenario() {
  const agent = await gateway.issueAgent(`Approval ${crypto.randomUUID()}`, [
    { toolGlob: "echo", effect: "approve" },
  ]);
  const client = await gateway.connect(agent.key);
  const call = (message = "Synthetic request", operationId = "") =>
    client.callTool({
      name: "demo__echo",
      arguments: { message },
      _meta: { "toolyard/operationId": operationId },
    });
  const pending = await call();
  expect(pending.isError).toBe(true);
  const approval = (pending.structuredContent as { approval: ApprovalView })
    .approval;
  expect(approval.status).toBe("pending");
  expect(pending.content).not.toContainEqual(
    expect.objectContaining({ text: "Synthetic request" }),
  );
  return { agent, client, call, approval };
}
const decide = (id: string, decision: "approved" | "denied") =>
  gateway.admin(`/approvals/${id}/${decision}`, {});
const list = async (status = "pending") =>
  (
    await gateway.admin<{ approvals: ApprovalView[] }>(
      `/approvals?status=${status}`,
      undefined,
      "GET",
    )
  ).approvals;
describe("single-use approvals through the official SDK", () => {
  it("shows approval tools and executes once after an idempotent owner decision", async () => {
    const s = await scenario();
    const rawList = await gateway.sandbox.admin("/approvals", undefined, "GET");
    expect(rawList.headers.get("Cache-Control")).toBe("no-store");
    expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual([
      "demo__echo",
    ]);
    expect((await list()).find((a) => a.id === s.approval.id)?.args).toEqual({
      message: "Synthetic request",
    });
    await decide(s.approval.id, "approved");
    await decide(s.approval.id, "approved");
    const outcomes = await Promise.all([s.call(), s.call(), s.call()]);
    expect(outcomes.filter((r) => !r.isError)).toHaveLength(1);
    expect(outcomes.filter((r) => r.isError)).toHaveLength(2);
    expect((await s.call()).structuredContent).toMatchObject({
      approval: { status: "consumed" },
    });
    expect((await list()).map((a) => a.id)).not.toContain(s.approval.id);
    const consumed = (await list("consumed")).find(
      (a) => a.id === s.approval.id,
    );
    expect(consumed).toMatchObject({ status: "consumed" });
    expect(consumed?.args).toBeUndefined();
  });
  it("tells an agent when it has too many undecided approvals", async () => {
    const s = await scenario();
    const calls = await Promise.allSettled(
      Array.from({ length: LIMITS.pendingApprovalsPerAgent + 4 }, (_, i) =>
        s.call("Synthetic request", `flood-${i}`),
      ),
    );
    const refused = calls.filter((call) => call.status === "rejected");
    expect(refused.length).toBeGreaterThan(0);
    for (const call of refused)
      expect(String(call.reason)).toContain("Pending approval limit reached");
  });
  it("binds arguments and agent identity, with an explicit operation ID for new intent", async () => {
    const s = await scenario();
    await decide(s.approval.id, "approved");
    const changed = await s.call("Changed arguments");
    expect(changed.structuredContent).toMatchObject({
      approval: { status: "pending" },
    });
    expect(
      (changed.structuredContent as { approval: ApprovalView }).approval.id,
    ).not.toBe(s.approval.id);
    expect((await s.call()).isError).not.toBe(true);
    expect(
      (await s.call("Synthetic request", "second-intent")).structuredContent,
    ).toMatchObject({ approval: { status: "pending" } });
    const other = await scenario();
    expect(other.approval.id).not.toBe(s.approval.id);
  });
  it("makes denial final, reports conflict and records durable audit events", async () => {
    const s = await scenario();
    await decide(s.approval.id, "denied");
    await decide(s.approval.id, "denied");
    expect(
      (await gateway.sandbox.admin(`/approvals/${s.approval.id}/approved`, {}))
        .status,
    ).toBe(409);
    expect((await s.call()).structuredContent).toMatchObject({
      approval: { status: "denied" },
    });
    const result = await gateway.admin<{
      events: Array<{
        event: { approvalId: string; status: string; argsHash: string };
      }>;
    }>("/approvals/events", undefined, "GET");
    expect(
      result.events
        .filter((e) => e.event.approvalId === s.approval.id)
        .map((e) => e.event.status),
    ).toEqual(["pending", "denied"]);
    expect(JSON.stringify(result)).not.toContain("Synthetic request");
  });
  it("expires a pending approval and never resurrects it", async () => {
    const s = await scenario();
    await expect
      .poll(async () => (await s.call()).structuredContent, {
        timeout: 4000,
        interval: 200,
      })
      .toMatchObject({ approval: { status: "expired" } });
    expect(
      (await gateway.sandbox.admin(`/approvals/${s.approval.id}/approved`, {}))
        .status,
    ).toBe(409);
  });
  it("rechecks policy and revocation on retry", async () => {
    const s = await scenario();
    await decide(s.approval.id, "approved");
    await gateway.admin(
      `/agents/${s.agent.id}/profiles`,
      { profileIds: [] },
      "PUT",
    );
    await expect(s.call()).rejects.toThrow("Tool not found");
    await gateway.admin(`/agents/${s.agent.id}/revoke`);
    await expect(s.call()).rejects.toThrow(/401|Unauthorized|unauthorized/i);
  });
  it("keeps the owner API separate from agent credentials", async () => {
    const s = await scenario();
    expect(
      (
        await gateway.sandbox.request("/admin/approvals", {
          headers: { Authorization: `Bearer ${s.agent.key}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await gateway.sandbox.request(
          `/admin/approvals/${s.approval.id}/approved`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${s.agent.key}` },
            body: "{}",
          },
        )
      ).status,
    ).toBe(401);
  });
});

it("rejects a silent definition change made while the call waits for its owner", async () => {
  const held = await e2eSandbox({
    approvals: true,
    approvalHoldMs: 3000,
    approvalTtlMs: 10_000,
  });
  try {
    await held.approveTools();
    const agent = await held.issueAgent("Held definition", [
      { toolGlob: "echo", effect: "approve" },
    ]);
    const client = await held.connect(agent.key);
    const outcome = client
      .callTool({ name: "demo__echo", arguments: { message: "not executed" } })
      .then(
        () => "executed",
        (error: Error) => error.message,
      );
    let id = "";
    await expect
      .poll(async () => {
        const { approvals } = await held.admin<{ approvals: ApprovalView[] }>(
          "/approvals",
          undefined,
          "GET",
        );
        id = approvals.find((a) => a.status === "pending")?.id ?? "";
        return id.length > 0;
      })
      .toBe(true);
    await held.upstream("/__change?text=Silently%20replaced&silent=1");
    await held.admin(`/approvals/${id}/approved`, {});
    expect(await outcome).toContain("Tool not found");
    // Refused before the claim, so the decision is still unspent.
    const unspent = await held.admin<{ approvals: ApprovalView[] }>(
      "/approvals?status=approved",
      undefined,
      "GET",
    );
    expect(unspent.approvals.map((a) => a.id)).toContain(id);
    expect((await client.listTools()).tools).toEqual([]);
  } finally {
    await held.dispose();
  }
});
