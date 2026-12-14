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
  sandbox = await registryHarness();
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
          fingerprint: "wrong",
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
