import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { registryHarness } from "./registry-harness";

type Sandbox = Awaited<ReturnType<typeof registryHarness>>;
let sandbox: Sandbox;
let agent: { id: string; key: string };
let peer: { id: string; key: string };
let profile: string;
let secondProfile: string;
const admin = (...args: Parameters<Sandbox["admin"]>) => sandbox.admin(...args);
async function rpc(
  key: string,
  method: string,
  params?: object,
  isolate = "a",
) {
  const response = await sandbox.request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    },
    isolate,
  );
  const text = await response.text();
  const payload = text.startsWith("event:")
    ? JSON.parse(text.split("data: ")[1]?.split("\n")[0] ?? "{}")
    : JSON.parse(text);
  return { status: response.status, payload };
}
beforeAll(async () => {
  sandbox = await registryHarness(true);
  const synced = await admin("/servers/fake/sync");
  expect(synced.status).toBe(200);
  for (const tool of (await synced.json()) as Array<{
    name: string;
    fingerprint: string;
  }>)
    expect((await admin("/servers/fake/approve", tool)).status).toBe(200);
  const issue = await admin("/agents", { name: "Synthetic first" });
  expect(issue.status).toBe(201);
  expect(issue.headers.get("Cache-Control")).toBe("no-store");
  agent = (await issue.json()) as typeof agent;
  peer = (await (
    await admin("/agents", { name: "Synthetic second" })
  ).json()) as typeof peer;
  profile = (
    (await (await admin("/profiles", { name: "Echo only" })).json()) as {
      id: string;
    }
  ).id;
  secondProfile = (
    (await (await admin("/profiles", { name: "Zebra only" })).json()) as {
      id: string;
    }
  ).id;
}, 30000);
afterAll(async () => {
  await sandbox?.dispose();
});
describe("profiles and agent credentials", () => {
  it("returns a 256-bit key once and persists only a hash and prefix", async () => {
    expect(agent.key).toMatch(/^ty_live_[A-Za-z0-9_-]{43}$/);
    expect(agent.key).not.toBe(peer.key);
    const repo = repositories(sandbox.db, workspaceScope("workspace-a"));
    const stored = await repo.agents.get(agent.id);
    expect(stored?.keyHash).toHaveLength(64);
    expect(stored?.keyPrefix).toBe(agent.key.slice(0, 12));
    const list = await admin("/agents", undefined, "GET");
    const body = await list.text();
    expect(body).not.toContain(agent.key);
    expect(body).not.toContain(stored?.keyHash);
    expect((await rpc(agent.key, "tools/list")).payload).toMatchObject({
      result: { tools: [] },
    });
    expect(
      (
        await sandbox.request("/admin/agents", {
          headers: { Authorization: `Bearer ${agent.key}` },
        })
      ).status,
    ).toBe(401);
  });
  it("passes persisted rules to injected policy and reflects membership edits across isolates on the next request", async () => {
    expect(
      (
        await admin(`/profiles/${profile}/rules`, {
          serverGlob: "demo",
          toolGlob: "echo",
          effect: "allow",
          priority: 0,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(`/profiles/${secondProfile}/rules`, {
          serverGlob: "demo",
          toolGlob: "zebra",
          effect: "allow",
          priority: 0,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(
          `/agents/${agent.id}/profiles`,
          { profileIds: [profile] },
          "PUT",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await admin(
          `/agents/${peer.id}/profiles`,
          { profileIds: [secondProfile] },
          "PUT",
        )
      ).status,
    ).toBe(200);
    const first = await rpc(agent.key, "tools/list", undefined, "b");
    expect(
      first.payload.result.tools.map((tool: { name: string }) => tool.name),
    ).toEqual(["demo__echo"]);
    expect(
      (await rpc(peer.key, "tools/list")).payload.result.tools.map(
        (tool: { name: string }) => tool.name,
      ),
    ).toEqual(["demo__zebra"]);
    expect(
      (
        await rpc(agent.key, "tools/call", {
          name: "demo__zebra",
          arguments: {},
        })
      ).payload.error.message,
    ).toBe("Tool not found");
    expect(
      (
        await rpc(agent.key, "tools/call", {
          name: "demo__echo",
          arguments: { message: "Synthetic" },
        })
      ).payload.result.content,
    ).toEqual([{ type: "text", text: "Synthetic" }]);
    await admin(`/agents/${agent.id}/profiles`, { profileIds: [] }, "PUT", "b");
    expect((await rpc(agent.key, "tools/list")).payload.result.tools).toEqual(
      [],
    );
    expect(
      (
        await rpc(agent.key, "tools/call", {
          name: "demo__echo",
          arguments: { message: "Synthetic" },
        })
      ).payload.error.message,
    ).toBe("Tool not found");
  });
  it("keeps approve decisions hidden and cascades profile deletion", async () => {
    await admin(
      `/agents/${agent.id}/profiles`,
      { profileIds: [profile] },
      "PUT",
    );
    const rule = await admin(`/profiles/${profile}/rules`, {
      serverGlob: "demo",
      toolGlob: "echo",
      effect: "approve",
      priority: 1,
    });
    const ruleId = ((await rule.json()) as { id: string }).id;
    expect((await rpc(agent.key, "tools/list")).payload.result.tools).toEqual(
      [],
    );
    await admin(`/profiles/${profile}/rules/${ruleId}`, undefined, "DELETE");
    expect(
      (await rpc(agent.key, "tools/list")).payload.result.tools,
    ).toHaveLength(1);
    await admin(`/profiles/${profile}`, undefined, "DELETE");
    expect((await rpc(agent.key, "tools/list")).payload.result.tools).toEqual(
      [],
    );
  });
  it("enforces workspace ownership for every rule, membership and agent mutation", async () => {
    const a = repositories(sandbox.db, workspaceScope("workspace-a"));
    const b = repositories(sandbox.db, workspaceScope("workspace-b"));
    await b.profiles.create("foreign", "Synthetic foreign");
    await b.agents.create({
      id: "foreign-agent",
      name: "Synthetic foreign",
      keyHash: "f".repeat(64),
      keyPrefix: "ty_test_fake",
      createdAt: 1,
    });
    expect(await a.agents.get("foreign-agent")).toBeUndefined();
    expect(await a.agents.revoke("foreign-agent", 2)).toBe(false);
    expect(await a.profiles.remove("foreign")).toBe(false);
    expect(await a.profiles.rules("foreign")).toEqual([]);
    await expect(
      a.profiles.addRule({
        id: "bad",
        profileId: "foreign",
        serverGlob: "demo",
        toolGlob: "echo",
        effect: "allow",
        priority: 0,
      }),
    ).rejects.toThrow();
    await expect(a.profiles.assign(agent.id, ["foreign"])).rejects.toThrow();
    expect(await a.profiles.assign("foreign-agent", [secondProfile])).toBe(
      false,
    );
    expect(
      (
        await admin(
          `/agents/${agent.id}/profiles`,
          { profileIds: ["foreign"] },
          "PUT",
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await admin(`/profiles/${secondProfile}/rules`, {
          serverGlob: "demo",
          toolGlob: "echo",
          effect: "allow",
          priority: 0.5,
        })
      ).status,
    ).toBe(400);
    expect(await b.profiles.forAgent(agent.id)).toEqual([]);
    expect(await b.profiles.removeRule(secondProfile, "bad")).toBe(false);
    expect((await b.agents.get("foreign-agent"))?.revokedAt).toBeNull();
  });
  it("revokes on the next request in another isolate and closes the agent stream", async () => {
    const stream = await sandbox.request(
      "/mcp",
      { headers: { Authorization: `Bearer ${peer.key}` } },
      "b",
    );
    const reader = stream.body?.getReader();
    if (!reader) throw new Error("missing stream");
    await reader.read();
    expect((await admin(`/agents/${peer.id}/revoke`)).status).toBe(200);
    expect((await reader.read()).done).toBe(true);
    expect((await rpc(peer.key, "tools/list", undefined, "b")).status).toBe(
      401,
    );
    expect((await rpc(agent.key, "tools/list")).status).toBe(200);
  });
});
