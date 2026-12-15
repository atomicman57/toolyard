import type { D1Database } from "@cloudflare/workers-types";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { vault } from "../packages/vault/src/index";
import { registryHarness } from "./registry-harness";

type Sandbox = Awaited<ReturnType<typeof registryHarness>>;
let sandbox: Sandbox;
let db: D1Database;
let mf: Miniflare;
const request = (...args: Parameters<Sandbox["request"]>) =>
  sandbox.request(...args);
const admin = (...args: Parameters<Sandbox["admin"]>) => sandbox.admin(...args);
const list = (...args: Parameters<Sandbox["list"]>) => sandbox.list(...args);
beforeAll(async () => {
  sandbox = await registryHarness({ grantDefaultAgent: true });
  db = sandbox.db;
  mf = sandbox.mf;
}, 30000);
afterAll(async () => {
  await sandbox?.dispose();
});
describe("registry coordination across gateway isolates", () => {
  it("denies MCP credentials at admin routes and rejects cross-origin mutations", async () => {
    expect((await request("/admin/servers")).status).toBe(401);
    expect(
      (
        await request("/admin/servers", {
          method: "POST",
          headers: {
            "x-test-admin": "approved",
            Origin: "https://evil.example",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
  });
  it("quarantines new tools, approves exact versions and delivers cross-isolate modern and legacy notices", async () => {
    const synced = await admin("/servers/fake/sync");
    expect(synced.status, await synced.clone().text()).toBe(200);
    expect(await list()).toEqual([]);
    const rows = (await synced.json()) as Array<{
      name: string;
      fingerprint: string;
    }>;
    const echo = rows.find((t) => t.name === "echo");
    if (!echo) throw new Error("missing tool");
    const legacy = await request("/mcp", {}, "b");
    expect(legacy.headers.get("Content-Type")).toBe("text/event-stream");
    const reader = legacy.body?.getReader();
    if (!reader) throw new Error("missing stream");
    await reader.read();
    const modern = await request(
      "/mcp",
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "listen-1",
          method: "subscriptions/listen",
          params: { notifications: { toolsListChanged: true } },
        }),
      },
      "b",
    );
    const modernReader = modern.body?.getReader();
    if (!modernReader) throw new Error("missing stream");
    expect(
      new TextDecoder().decode((await modernReader.read()).value),
    ).toContain("notifications/subscriptions/acknowledged");
    expect(
      (
        await admin("/servers/fake/approve", {
          name: "echo",
          fingerprint: "0".repeat(64),
        })
      ).status,
    ).toBe(409);
    expect((await admin("/servers/fake/approve", echo)).status).toBe(200);
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "notifications/tools/list_changed",
    );
    const notification = new TextDecoder().decode(
      (await modernReader.read()).value,
    );
    expect(notification).toContain("io.modelcontextprotocol/subscriptionId");
    expect(notification).toContain("listen-1");
    expect((await list("b")).map((t: { name: string }) => t.name)).toEqual([
      "demo__echo",
    ]);
    await reader.cancel();
    await modernReader.cancel();
  });
  it("re-quarantines changed definitions, retains the approved baseline and rejects stale approvals", async () => {
    const repo = repositories(db, workspaceScope("workspace-a"));
    const previous = (await repo.catalog.list("fake")).find(
      (t) => t.name === "echo",
    );
    if (!previous) throw new Error("missing fixture");
    await repo.catalog.sync(
      "fake",
      [
        {
          name: "echo",
          fingerprint: "f".repeat(64),
          definition: JSON.stringify({
            name: "echo",
            description: "changed",
            inputSchema: { type: "object" },
          }),
        },
      ],
      2,
    );
    expect(await list()).toEqual([]);
    expect(
      (await repo.catalog.list("fake")).find((tool) => tool.name === "echo")
        ?.approvedDefinition,
    ).toContain("Fake echo");
    expect(
      (
        await admin("/servers/fake/approve", {
          name: "echo",
          fingerprint: previous.fingerprint,
        })
      ).status,
    ).toBe(409);
    expect(
      await repositories(db, workspaceScope("workspace-b")).catalog.list(),
    ).toEqual([]);
  });
  it("marks down after three failures, opens a circuit and recovers after its cooldown", async () => {
    const repo = repositories(db, workspaceScope("workspace-a"));
    await admin(
      "/servers/fake",
      { url: "https://fake.example/failure" },
      "PATCH",
    );
    for (let i = 0; i < 3; i++)
      expect((await admin("/servers/fake/sync")).status).toBe(503);
    expect(await repo.catalog.health("fake")).toMatchObject({
      status: "down",
      failures: 3,
    });
    expect((await admin("/servers/fake/sync")).status).toBe(503);
    expect((await repo.catalog.health("fake"))?.failures).toBe(3);
    await db
      .prepare(
        "UPDATE server_health SET open_until=0 WHERE workspace_id=? AND server_id=?",
      )
      .bind("workspace-a", "fake")
      .run();
    await admin("/servers/fake", { url: "https://fake.example/mcp" }, "PATCH");
    expect((await admin("/servers/fake/sync")).status).toBe(200);
    expect(await repo.catalog.health("fake")).toMatchObject({
      status: "up",
      failures: 0,
    });
  });
});

it("resyncs both modern subscriptions and legacy unsolicited change notifications", async () => {
  const repo = repositories(db, workspaceScope("workspace-a"));
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  await admin("/servers", {
    id: "legacy",
    slug: "legacy",
    displayName: "Synthetic legacy",
    transport: "http",
    url: "https://fake.example/legacy",
    authKind: "bearer",
    enabled: true,
  });
  await repo.secrets.put(
    {
      serverId: "legacy",
      field: "bearer",
      ...(await vault({ currentVersion: 1, get: async () => key }).seal(
        { workspaceId: "workspace-a", serverId: "legacy", field: "bearer" },
        new TextEncoder().encode("fake-downstream-credential"),
      )),
    },
    1,
  );
  expect((await admin("/servers/legacy/sync")).status).toBe(200);
  const fake = await mf.getWorker("fake");
  const fakeHeaders = { Authorization: "Bearer fake-downstream-credential" };
  await expect
    .poll(
      async () =>
        await (
          await fake.fetch("https://fake.example/__listeners", {
            headers: fakeHeaders,
          })
        ).json(),
      { timeout: 3000 },
    )
    .toMatchObject({ modern: 1, legacy: 1 });
  await fake.fetch("https://fake.example/__change?text=Updated%20definition", {
    headers: fakeHeaders,
  });
  await expect
    .poll(
      async () =>
        (await repo.catalog.list()).filter(
          (tool) =>
            tool.name === "echo" &&
            tool.definition.includes("Updated definition"),
        ).length,
      { timeout: 3000 },
    )
    .toBe(2);
});

const rpc = async (method: string, params: object = {}, isolate = "a") => {
  const response = await request(
    "/mcp",
    {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    isolate,
  );
  const text = await response.text();
  return JSON.parse(
    text.startsWith("event:")
      ? (text.split("data: ")[1]?.split("\n")[0] ?? "{}")
      : text,
  ) as { result?: Record<string, unknown>; error?: { message: string } };
};
const sealBearer = async (serverId: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  await repositories(db, workspaceScope("workspace-a")).secrets.put(
    {
      serverId,
      field: "bearer",
      ...(await vault({ currentVersion: 1, get: async () => key }).seal(
        { workspaceId: "workspace-a", serverId, field: "bearer" },
        new TextEncoder().encode("fake-downstream-credential"),
      )),
    },
    Date.now(),
  );
};
const approveAll = async (serverId: string) => {
  const rows = (await (
    await admin(`/servers/${serverId}/sync`)
  ).json()) as Array<{ name: string; fingerprint: string }>;
  for (const row of rows) await admin(`/servers/${serverId}/approve`, row);
};
const fakeUpstream = async (path: string) =>
  (await mf.getWorker("fake")).fetch(`https://fake.example${path}`, {
    headers: { Authorization: "Bearer fake-downstream-credential" },
  });

describe("registry review follow-ups", () => {
  it("advertises listChanged in registry mode", async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "synthetic", version: "0" },
    });
    expect(init.result?.["capabilities"]).toMatchObject({
      tools: { listChanged: true },
    });
  });
  it("re-reads the live definition on every call, so silent drift is caught at once", async () => {
    const repo = repositories(db, workspaceScope("workspace-a"));
    await approveAll("fake");
    const before = await rpc("tools/call", {
      name: "demo__echo",
      arguments: { message: "synthetic" },
    });
    expect(before.result?.["content"]).toEqual([
      { type: "text", text: "synthetic" },
    ]);
    // No notification: only the call-time check can notice this change, and it
    // happens well inside the 5 s list cache window.
    await fakeUpstream("/__change?text=Silently%20drifted&silent=1");
    const after = await rpc("tools/call", {
      name: "demo__echo",
      arguments: { message: "synthetic" },
    });
    expect(after.error?.message).toContain("Tool not found");
    const echo = (await repo.catalog.list("fake")).find(
      (tool) => tool.name === "echo",
    );
    expect(echo?.definition).toContain("Silently drifted");
    expect(echo?.approvedFingerprint).toBeNull();
    expect(echo?.approvedDefinition).not.toContain("Silently drifted");
  });
  it("drops the credential, catalog and health when a PATCH moves the server to another origin", async () => {
    const repo = repositories(db, workspaceScope("workspace-a"));
    await approveAll("fake");
    expect(
      (await list()).some((tool: { name: string }) =>
        tool.name.startsWith("demo__"),
      ),
    ).toBe(true);
    try {
      const moved = await admin(
        "/servers/fake",
        { url: "https://elsewhere.example/mcp" },
        "PATCH",
      );
      expect(await moved.json()).toEqual({
        updated: true,
        credentialCleared: true,
      });
      expect(await repo.secrets.get("fake", "bearer")).toBeUndefined();
      expect(await repo.catalog.list("fake")).toEqual([]);
      expect(await repo.catalog.health("fake")).toBeNull();
      expect(
        (await list()).some((tool: { name: string }) =>
          tool.name.startsWith("demo__"),
        ),
      ).toBe(false);
      // Without a credential for the new origin, nothing is sent anywhere.
      expect((await admin("/servers/fake/sync")).status).toBe(503);
    } finally {
      await admin(
        "/servers/fake",
        { url: "https://fake.example/mcp" },
        "PATCH",
      );
      await sealBearer("fake");
    }
  });
  it("answers malformed admin input with 400, not 503", async () => {
    for (const response of [
      await request("/admin/servers", {
        method: "POST",
        headers: { "x-test-admin": "approved" },
        body: "{",
      }),
      await request("/admin/servers/%E0%A4%A", {
        headers: { "x-test-admin": "approved" },
      }),
      await admin("/servers/fake/approve", { name: 1, fingerprint: "x" }),
      await admin("/servers/fake/approve", { name: "echo" }),
      await admin("/servers/fake", { enabled: "yes" }, "PATCH"),
    ])
      expect(response.status).toBe(400);
  });
  it("keeps the owner's risk while a tool is gone, and drops it when the URL moves", async () => {
    const repo = repositories(db, workspaceScope("workspace-a"));
    const risk = async () =>
      (await repo.catalog.list("fake")).find((tool) => tool.name === "echo")
        ?.risk;
    await admin("/servers/fake/sync");
    for (const body of [
      { name: "echo" },
      { name: "echo", risk: "harmless" },
      { risk: "money" },
    ])
      expect((await admin("/servers/fake/risk", body)).status).toBe(400);
    expect(
      (await admin("/servers/fake/risk", { name: "missing", risk: "money" }))
        .status,
    ).toBe(404);
    expect(
      (await admin("/servers/fake/risk", { name: "echo", risk: "money" }))
        .status,
    ).toBe(200);
    expect(await risk()).toBe("money");
    expect(sandbox.logs.join("\n")).toContain("registry.tool.risk_changed");
    await repo.catalog.sync("fake", [], Date.now());
    expect(await risk()).toBeUndefined();
    await admin("/servers/fake/sync");
    expect(await risk()).toBe("money");
    await admin(
      "/servers/fake",
      { url: "https://fake.example/mcp?v=2" },
      "PATCH",
    );
    await admin("/servers/fake/sync");
    expect(await risk()).toBeNull();
    await admin("/servers/fake", { url: "https://fake.example/mcp" }, "PATCH");
  });
  it("rate-limits admin routes per client and spends the strict budget on failures", async () => {
    const limitedClient = await request("/admin/servers", {
      headers: {
        "x-test-admin": "approved",
        "x-test-limited": "CLIENT_LIMITER",
      },
    });
    expect(limitedClient.status).toBe(429);
    expect(limitedClient.headers.get("Retry-After")).toBe("60");
    const strict = { "x-test-limited": "AUTH_LIMITER" };
    expect((await request("/admin/servers", { headers: strict })).status).toBe(
      429,
    );
    expect(
      (
        await request("/admin/servers", {
          headers: { ...strict, "x-test-admin": "approved" },
        })
      ).status,
    ).toBe(200);
  });
  it("caps a workspace at 64 servers", async () => {
    const existing = (
      (await (await admin("/servers", undefined, "GET")).json()) as unknown[]
    ).length;
    const ids = Array.from({ length: 64 - existing }, (_, i) => `quota-${i}`);
    try {
      for (const id of ids)
        expect(
          (
            await admin("/servers", {
              id,
              slug: id,
              displayName: "Synthetic quota",
              transport: "http",
              url: "https://fake.example/mcp",
              authKind: "bearer",
            })
          ).status,
        ).toBe(201);
      const over = await admin("/servers", {
        id: "quota-over",
        slug: "quota-over",
        displayName: "Synthetic quota",
        transport: "http",
        url: "https://fake.example/mcp",
        authKind: "bearer",
      });
      expect(over.status).toBe(409);
      expect(await over.json()).toEqual({ error: "server_limit" });
    } finally {
      for (const id of ids) await admin(`/servers/${id}`, undefined, "DELETE");
    }
  });
});
