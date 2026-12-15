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
  sandbox = await registryHarness();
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
    // A change announced just before the revocation may still be in flight.
    while (!(await reader.read()).done);
    expect((await rpc(peer.key, "tools/list", undefined, "b")).status).toBe(
      401,
    );
    expect((await rpc(agent.key, "tools/list")).status).toBe(200);
  });
});

describe("profile and key lifecycle review follow-ups", () => {
  const repo = () => repositories(sandbox.db, workspaceScope("workspace-a"));
  const issue = async (name: string) =>
    (await (await admin("/agents", { name })).json()) as {
      id: string;
      key: string;
    };
  it("orders equal-priority rules deny, then approve, then allow", async () => {
    const created = (await (
      await admin("/profiles", { name: "Tie ordering" })
    ).json()) as { id: string };
    for (const [effect, priority] of [
      ["allow", 10],
      ["approve", 10],
      ["deny", 10],
      ["allow", 20],
    ] as const)
      expect(
        (
          await admin(`/profiles/${created.id}/rules`, {
            serverGlob: "demo",
            toolGlob: "echo",
            effect,
            priority,
          })
        ).status,
      ).toBe(201);
    type Ordered = Array<{ effect: string; priority: number }>;
    const order = (rules: Ordered) =>
      rules.map(({ effect, priority }) => `${priority}:${effect}`);
    const expected = ["20:allow", "10:deny", "10:approve", "10:allow"];
    expect(
      order(
        (await (
          await admin(`/profiles/${created.id}/rules`, undefined, "GET")
        ).json()) as Ordered,
      ),
    ).toEqual(expected);
    const member = await issue("Tie ordering member");
    expect(
      (
        await admin(
          `/agents/${member.id}/profiles`,
          { profileIds: [created.id] },
          "PUT",
        )
      ).status,
    ).toBe(200);
    // The snapshot handed to policy has the same order.
    expect(order(await repo().profiles.forAgent(member.id))).toEqual(expected);
    expect(
      (await admin(`/profiles/${created.id}`, undefined, "DELETE")).status,
    ).toBe(204);
  });
  it("rotates a key, audits issue, rotation and revocation, and refuses repeats", async () => {
    const subject = await issue("Rotation subject");
    const stream = await sandbox.request("/mcp", {
      headers: { Authorization: `Bearer ${subject.key}` },
    });
    const reader = stream.body?.getReader();
    if (!reader) throw new Error("missing stream");
    await reader.read();
    const rotated = await admin(`/agents/${subject.id}/rotate`);
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as { id: string; key: string };
    expect(next.id).toBe(subject.id);
    expect(next.key).toMatch(/^ty_live_[A-Za-z0-9_-]{43}$/);
    expect(next.key).not.toBe(subject.key);
    // Closing a stream preserves already buffered invalidations from earlier
    // profile writes. Drain those frames, but still require prompt closure.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
            expect(new TextDecoder().decode(chunk.value)).toContain(
              "notifications/tools/list_changed",
            );
          }
        })(),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(
            () => reject(new Error("rotated stream did not close")),
            3000,
          );
        }),
      ]);
    } finally {
      clearTimeout(deadline);
      await reader.cancel();
    }
    expect((await rpc(subject.key, "tools/list")).status).toBe(401);
    expect((await rpc(next.key, "tools/list")).status).toBe(200);
    expect((await admin(`/agents/${subject.id}/revoke`)).status).toBe(200);
    expect((await admin(`/agents/${subject.id}/revoke`)).status).toBe(409);
    expect((await admin(`/agents/${subject.id}/rotate`)).status).toBe(409);
    expect((await admin("/agents/unknown/revoke")).status).toBe(404);
    expect((await admin("/agents/unknown/rotate")).status).toBe(404);
    const events = (await (
      await admin(`/agents/${subject.id}/events`, undefined, "GET")
    ).json()) as Array<{ event: string; keyPrefix: string }>;
    expect(events.map(({ event, keyPrefix }) => [event, keyPrefix])).toEqual([
      ["issued", subject.key.slice(0, 12)],
      ["rotated", next.key.slice(0, 12)],
      ["revoked", next.key.slice(0, 12)],
    ]);
    const body = JSON.stringify(events);
    expect(body).not.toContain(subject.key);
    expect(body).not.toContain(next.key);
    expect(
      (await admin("/agents/unknown/events", undefined, "GET")).status,
    ).toBe(404);
  });
  it("answers malformed bodies with 400", async () => {
    const target = (await (
      await admin("/profiles", { name: "Malformed target" })
    ).json()) as { id: string };
    for (const [path, method] of [
      ["/agents", "POST"],
      ["/profiles", "POST"],
      [`/profiles/${target.id}/rules`, "POST"],
      [`/agents/${agent.id}/profiles`, "PUT"],
    ] as const)
      for (const body of ["{", "[]", "null", '"text"'])
        expect(
          (
            await sandbox.request(`/admin${path}`, {
              method,
              headers: { "x-test-admin": "approved" },
              body,
            })
          ).status,
          `${method} ${path} ${body}`,
        ).toBe(400);
    for (const glob of ["**", "a**b", "***", "", "a/b", "x".repeat(129)])
      expect(
        (
          await admin(`/profiles/${target.id}/rules`, {
            serverGlob: glob,
            toolGlob: "echo",
            effect: "allow",
            priority: 1,
          })
        ).status,
        glob,
      ).toBe(400);
    expect(
      (
        await admin(
          `/agents/${agent.id}/profiles`,
          {
            profileIds: ["missing-profile"],
          },
          "PUT",
        )
      ).status,
    ).toBe(400);
    expect(
      (await admin("/profiles", { name: "Malformed target" })).status,
    ).toBe(409);
    await admin(`/profiles/${target.id}`, undefined, "DELETE");
  });
  it("enforces 64 memberships, 64 profiles and 256 rules", async () => {
    expect(
      (
        await admin(
          `/agents/${agent.id}/profiles`,
          { profileIds: Array.from({ length: 65 }, (_, i) => `p${i}`) },
          "PUT",
        )
      ).status,
    ).toBe(400);
    const existing = await repo().profiles.count();
    const created: string[] = [];
    for (let i = existing; i < 64; i++)
      created.push(
        (
          (await (await admin("/profiles", { name: `Limit ${i}` })).json()) as {
            id: string;
          }
        ).id,
      );
    const over = await admin("/profiles", { name: "Limit over" });
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "profile_limit" });
    const holder = created[0] ?? profile;
    for (let i = await repo().profiles.ruleCount(); i < 256; i++)
      await repo().profiles.addRule({
        id: `limit-rule-${i}`,
        profileId: holder,
        serverGlob: "demo",
        toolGlob: `t${i}`,
        effect: "deny",
        priority: 0,
      });
    const rule = await admin(`/profiles/${holder}/rules`, {
      serverGlob: "demo",
      toolGlob: "echo",
      effect: "allow",
      priority: 1,
    });
    expect(rule.status).toBe(409);
    expect(await rule.json()).toEqual({ error: "rule_limit" });
    for (const id of created)
      await admin(`/profiles/${id}`, undefined, "DELETE");
  });
  it("caps active agents at 1,000 and frees a slot on revocation", async () => {
    const active = await repo().agents.countActive();
    const statements = Array.from({ length: 1000 - active }, (_, i) =>
      sandbox.db
        .prepare(
          "INSERT INTO agents (workspace_id,id,name,key_hash,key_prefix,created_at) VALUES ('workspace-a',?,?,?,'ty_live_limi',1)",
        )
        .bind(
          `limit-agent-${i}`,
          "Synthetic",
          i.toString(16).padStart(64, "0"),
        ),
    );
    for (let i = 0; i < statements.length; i += 100)
      await sandbox.db.batch(statements.slice(i, i + 100));
    expect(await repo().agents.countActive()).toBe(1000);
    const over = await admin("/agents", { name: "Over the limit" });
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "agent_limit" });
    // Revoked agents don't count against the budget.
    expect((await admin("/agents/limit-agent-0/revoke")).status).toBe(200);
    expect((await admin("/agents", { name: "Fits again" })).status).toBe(201);
  });
});
