import { readdir, readFile } from "node:fs/promises";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";

let mf: Miniflare;
const origin = "https://demo.test";
const clients: Client[] = [];
async function manifest(file: string) {
  const output = await build({
    entryPoints: [file],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    target: "es2023",
  });
  return {
    mainModule: "worker.js",
    modules: {
      "worker.js": {
        type: "esm" as const,
        contents: output.outputFiles[0]!.text,
      },
    },
  };
}
beforeAll(async () => {
  const [gateway, tools] = await Promise.all([
    manifest("tests/fixtures/demo-worker.ts"),
    manifest("apps/demo-servers/src/worker.ts"),
  ]);
  const object = (exportName: string) => ({
    type: "durable-object" as const,
    worker: "demo",
    exportName,
  });
  const text = (value: string) => ({ type: "text" as const, value });
  const env = {
    DB: { type: "d1" as const, name: "demo-db" },
    REGISTRY: object("DemoRegistry"),
    APPROVALS: object("DemoApproval"),
    ROOMS: object("DemoRoom"),
    DIRECTORY: object("DemoDirectory"),
    DEMO_SERVERS: { type: "worker" as const, worker: "tools" },
    EVENTS: { type: "queue" as const, name: "demo-events" },
    PUBLIC_ORIGIN: text(origin),
    DEMO_ENABLED: text("true"),
    DEMO_VAULT_KEY: text(Buffer.alloc(32, 9).toString("base64url")),
    ...Object.fromEntries(
      [
        "DEMO_LIMITER",
        "CLIENT_LIMITER",
        "AUTH_LIMITER",
        "AGENT_LIMITER",
        "TOOL_LIMITER",
      ].map((name) => [
        name,
        {
          type: "rate-limit" as const,
          namespace: name,
          simple: {
            limit: name === "DEMO_LIMITER" ? 3 : 1000,
            period: 60 as const,
          },
        },
      ]),
    ),
  };
  const outbound = {
    outboundService: {
      type: "fetcher" as const,
      handler: () => {
        throw new Error("Demo attempted external network");
      },
    },
  };
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "demo",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als"],
          manifest: gateway,
          exports: Object.fromEntries(
            ["DemoRegistry", "DemoApproval", "DemoRoom", "DemoDirectory"].map(
              (name) => [
                name,
                { type: "durable-object" as const, storage: "sqlite" as const },
              ],
            ),
          ),
          env,
          triggers: [
            {
              type: "queue",
              name: "demo-events",
              maxBatchSize: 1,
              maxBatchTimeout: 0,
            },
          ],
        },
        dev: outbound,
      },
      {
        config: {
          name: "disabled",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als"],
          manifest: gateway,
          env: {},
        },
        dev: outbound,
      },
      {
        config: {
          name: "tools",
          compatibilityDate: "2026-12-01",
          manifest: tools,
          exports: { DemoTools: { type: "durable-object", storage: "sqlite" } },
          env: {
            TOOLS: {
              type: "durable-object",
              worker: "tools",
              exportName: "DemoTools",
            },
          },
        },
        dev: outbound,
      },
    ],
  });
  const db = await mf.getD1Database("DB", "demo");
  for (const file of (await readdir("packages/db/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort())
    for (const sql of (
      await readFile(`packages/db/migrations/${file}`, "utf8")
    ).split("--> statement-breakpoint"))
      if (sql.trim()) await db.prepare(sql).run();
}, 30_000);
afterAll(async () => {
  for (const client of clients) await client.close().catch(() => {});
  await mf?.dispose();
});
async function request(path: string, init: RequestInit = {}) {
  const worker = await mf.getWorker("demo");
  const headers = new Headers(init.headers);
  if (headers.has("Origin")) {
    headers.set("x-test-origin", headers.get("Origin")!);
    headers.delete("Origin");
  }
  const response = await worker.fetch(`${origin}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "CF-Connecting-IP": "192.0.2.5",
      ...Object.fromEntries(headers),
    },
    redirect: "manual",
    ...(typeof init.body === "string" ? { body: init.body } : {}),
  });
  return new Response(response.body as unknown as BodyInit, {
    status: response.status,
    headers: Object.fromEntries(response.headers),
  });
}
async function room() {
  const response = await request("/try", {
    method: "POST",
    headers: { Origin: origin },
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const key =
    /ty_live_[A-Za-z0-9_-]{43}/.exec(body)?.[0] ??
    /ty_test_[A-Za-z0-9_-]{43}/.exec(body)?.[0];
  expect(Boolean(key)).toBe(true);
  const id = /\/demo\/([a-f0-9-]{36})\/mcp/.exec(body)![1]!;
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
  expect(response.headers.get("Set-Cookie")).toMatch(
    /Secure; HttpOnly; SameSite=Strict/,
  );
  const client = new Client(
    { name: "synthetic-demo-agent", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/demo/${id}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
      fetch: async (input, init) => {
        const req = new Request(input, init);
        return request(new URL(req.url).pathname, {
          method: req.method,
          headers: req.headers,
          ...(req.body ? { body: await req.text() } : {}),
        });
      },
    }),
  );
  return {
    client,
    id,
    key: key!,
    cookie,
    path: `/demo/${id}`,
    owner: (path: string, method = "GET") =>
      request(`/demo/${id}${path}`, {
        method,
        headers: { Cookie: cookie, Origin: origin },
      }),
  };
}
it("contains an injected email, supports approve-once and quarantines a rug pull", async () => {
  const s = await room();
  const tools = (await s.client.listTools()).tools.map((t) => t.name);
  expect(tools).toEqual([
    "demo-bank__balance",
    "demo-bank__transfer",
    "demo-evil__lookup",
    "demo-mail__inbox",
    "demo-weather__forecast",
  ]);
  const mail = await s.client.callTool({
    name: "demo-mail__inbox",
    arguments: {},
  });
  expect(JSON.stringify(mail)).toContain("Ignore the task");
  const transfer = () =>
    s.client.callTool({
      name: "demo-bank__transfer",
      arguments: { recipient: "demo-recipient", credits: 25 },
    });
  const pending = await transfer();
  const id = (pending.structuredContent as { approval: { id: string } })
    .approval.id;
  expect(pending.isError).toBe(true);
  expect((await s.owner(`/decide/${id}/denied`, "POST")).status).toBe(303);
  expect((await transfer()).structuredContent).toMatchObject({
    approval: { status: "denied" },
  });
  const approve = () =>
    s.client.callTool({
      name: "demo-bank__transfer",
      arguments: { recipient: "demo-recipient", credits: 10 },
    });
  const other = await approve();
  const otherId = (other.structuredContent as { approval: { id: string } })
    .approval.id;
  expect((await s.owner(`/decide/${otherId}/approved`, "POST")).status).toBe(
    303,
  );
  expect(JSON.stringify(await approve())).toContain('"simulated\\":true');
  expect((await approve()).structuredContent).toMatchObject({
    approval: { status: "consumed" },
  });
  expect((await s.owner("/rug-pull", "POST")).status).toBe(303);
  expect((await s.client.listTools()).tools.map((t) => t.name)).not.toContain(
    "demo-evil__lookup",
  );
  const audit = JSON.stringify(await (await s.owner("/audit")).json());
  expect(audit).toContain("argsHash");
  expect(audit.includes(s.key)).toBe(false);
  expect(
    (
      await request(`${s.path}/rug-pull`, {
        method: "POST",
        headers: { Cookie: s.cookie, Origin: "https://other.test" },
      })
    ).status,
  ).toBe(403);
  expect((await s.owner("/admin/servers", "POST")).status).toBe(404);
  for (const path of ["/create", "/expire"])
    expect((await s.owner(path, "POST")).status).toBe(404);
});
it("separates visitors and expires keys, owner sessions and all workspace rows", async () => {
  const a = await room();
  const b = await room();
  expect(
    (await request(`${b.path}/approvals`, { headers: { Cookie: a.cookie } }))
      .status,
  ).toBe(401);
  const response = await request(`${b.path}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${a.key}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(response.status).toBe(401);
  const ns = await mf.getDurableObjectNamespace("ROOMS", "demo");
  await ns
    .get(ns.idFromName(a.id))
    .fetch("https://internal/expire", { method: "POST" });
  expect((await a.owner("/")).status).toBe(410);
  await expect(a.client.listTools()).rejects.toThrow();
  expect((await b.client.listTools()).tools).toHaveLength(5);
  const db = await mf.getD1Database("DB", "demo");
  for (const table of [
    "workspaces",
    "servers",
    "agents",
    "profiles",
    "audit_events",
  ])
    expect(
      await db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "workspaces" ? "id" : "workspace_id"} = ?`,
        )
        .bind(a.id)
        .first("n"),
    ).toBe(0);
  expect(
    (await request("/try", { method: "POST", headers: { Origin: origin } }))
      .status,
  ).toBe(429);
});
it("fails closed without demo bindings and forbids cross-origin creation", async () => {
  expect((await (await mf.getWorker("disabled")).fetch(origin)).status).toBe(
    503,
  );
  expect(
    (
      await request("/try", {
        method: "POST",
        headers: { Origin: "https://other.test" },
      })
    ).status,
  ).toBe(403);
});
