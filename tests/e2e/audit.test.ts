import { afterAll, beforeAll, expect, it } from "vitest";
import { type AuditRow, verifyAudit } from "../../packages/telemetry/src/index";
import { e2eSandbox } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
beforeAll(async () => {
  gateway = await e2eSandbox({ audit: true, approvals: true });
  await gateway.approveTools();
}, 30_000);
afterAll(() => gateway?.dispose());
const rows = async () =>
  (await gateway.admin<{ rows: AuditRow[] }>("/audit", undefined, "GET")).rows;
it("journals SDK calls synchronously before dispatch and completes them through a local Queue", async () => {
  const agent = await gateway.issueAgent("Audited read", [
    { toolGlob: "echo", effect: "allow" },
  ]);
  const client = await gateway.connect(agent.key);
  expect(
    (
      await client.callTool({
        name: "demo__echo",
        arguments: { message: "never-in-journal" },
        _meta: { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` },
      })
    ).isError,
  ).not.toBe(true);
  await expect
    .poll(async () =>
      (await rows()).map((row) => JSON.parse(row.payload).status),
    )
    .toContain("ok");
  const journal = await rows();
  expect(verifyAudit("workspace-a", journal)).toBe(true);
  expect(journal.map((row) => JSON.parse(row.payload).status)).toEqual([
    "started",
    "ok",
  ]);
  expect(JSON.stringify(journal)).not.toContain("never-in-journal");
});
it("audits denial without echoing arguments or caller metadata", async () => {
  const agent = await gateway.issueAgent("Audited denial", []);
  const client = await gateway.connect(agent.key);
  await expect(
    client.callTool({
      name: "demo__echo",
      arguments: { message: "sensitive-synthetic" },
      _meta: { password: "sensitive-synthetic" },
    }),
  ).rejects.toThrow("Tool not found");
  await expect
    .poll(async () =>
      (await rows()).map((row) => JSON.parse(row.payload).status),
    )
    .toContain("error");
  expect(JSON.stringify(await rows())).not.toContain("sensitive-synthetic");
});
it("delivers durable approval events to the same hash chain", async () => {
  const agent = await gateway.issueAgent("Audited approval", [
    { toolGlob: "echo", effect: "approve" },
  ]);
  const client = await gateway.connect(agent.key);
  const result = await client.callTool({
    name: "demo__echo",
    arguments: { message: "synthetic approval" },
  });
  const id = (result.structuredContent as { approval: { id: string } }).approval
    .id;
  await gateway.admin(`/approvals/${id}/denied`, {});
  await expect
    .poll(
      async () =>
        (await rows())
          .map((row) => JSON.parse(row.payload))
          .filter((event) => event.kind === "approval")
          .map((event) => event.status),
      { timeout: 8000 },
    )
    .toEqual(["pending", "denied"]);
  expect(verifyAudit("workspace-a", await rows())).toBe(true);
});
