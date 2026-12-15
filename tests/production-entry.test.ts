import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hashApiKey } from "../apps/gateway/src/keys";
import {
  provisionWorkspace,
  repositories,
  workspaceScope,
} from "../packages/db/src/index";
import { OWNER_TOKEN, OWNER_TOKEN_HASH } from "./fixtures/owner";

let mf: Miniflare;
let directory = "";
let output = "";
const key = `ty_test_${"a".repeat(43)}`;
const missing = [
  "DB",
  "REGISTRY",
  "APPROVALS",
  "CONNECTORS",
  "OAUTH_KV",
  "EVENTS",
  "TOOL_LIMITER",
  "CLIENT_LIMITER",
  "AUTH_LIMITER",
  "AGENT_LIMITER",
  "VAULT_KEYS",
  "VAULT_CURRENT_VERSION",
  "APPROVAL_WEBHOOK_SECRET",
  "OWNER_TOKEN_SHA256",
  "PUBLIC_ORIGIN",
  "WORKSPACE_ID",
  "EGRESS_VERIFIED",
  "GATEWAY_ENABLED",
] as const;
/** Everything bound, but one value or flag wrong. */
const invalid = [
  "http-origin",
  "unknown-vault-version",
  "private-fetch",
  "malformed-webhook-secret",
];
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "toolyard-dry-run-"));
  const result = await promisify(execFile)(
    fileURLToPath(new URL("../node_modules/.bin/wrangler", import.meta.url)),
    [
      "deploy",
      "--dry-run",
      "--config",
      "apps/gateway/wrangler.jsonc",
      "--outdir",
      directory,
    ],
    {
      env: {
        PATH: process.env["PATH"],
        HOME: directory,
        NO_COLOR: "1",
        WRANGLER_SEND_METRICS: "false",
      },
    },
  );
  output = result.stdout;
  const manifest = {
    mainModule: "index.js",
    modules: {
      "index.js": {
        type: "esm" as const,
        contents: await readFile(join(directory, "index.js"), "utf8"),
      },
    },
  };
  const text = (value: string) => ({ type: "text" as const, value });
  const env = {
    DB: {
      type: "d1" as const,
      name: "production-db",
      id: "00000000-0000-0000-0000-000000000001",
    },
    REGISTRY: {
      type: "durable-object" as const,
      worker: "enabled",
      exportName: "RegistryCoordinator",
    },
    APPROVALS: {
      type: "durable-object" as const,
      worker: "enabled",
      exportName: "ApprovalDO",
    },
    CONNECTORS: {
      type: "durable-object" as const,
      worker: "enabled",
      exportName: "ConnectorHub",
    },
    OAUTH_KV: { type: "kv" as const, id: "production-oauth" },
    EVENTS: { type: "queue" as const, name: "production-events" },
    ...Object.fromEntries(
      ["CLIENT_LIMITER", "AUTH_LIMITER", "AGENT_LIMITER", "TOOL_LIMITER"].map(
        (name) => [
          name,
          {
            type: "rate-limit" as const,
            namespace: name,
            simple: { limit: 1000, period: 60 as const },
          },
        ],
      ),
    ),
    GATEWAY_ENABLED: text("true"),
    EGRESS_VERIFIED: text("true"),
    PUBLIC_ORIGIN: text("https://gateway.test"),
    WORKSPACE_ID: text("production-test"),
    OWNER_TOKEN_SHA256: text(OWNER_TOKEN_HASH),
    VAULT_KEYS: text(
      JSON.stringify({ "1": Buffer.alloc(32, 7).toString("base64url") }),
    ),
    VAULT_CURRENT_VERSION: text("1"),
    APPROVAL_WEBHOOK_URL: text("https://hook.example/notify"),
    APPROVAL_WEBHOOK_SECRET: text(
      `whsec_${Buffer.alloc(24, 7).toString("base64")}`,
    ),
  };
  const workers = [
    "enabled",
    "disabled",
    ...missing.map((name) => `missing-${name}`),
    ...invalid,
  ].map((name) => ({
    config: {
      name,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: [
        "nodejs_als",
        ...(name === "private-fetch" ? [] : ["global_fetch_strictly_public"]),
      ],
      manifest,
      ...(name === "enabled"
        ? {
            exports: {
              ConnectorHub: {
                type: "durable-object" as const,
                storage: "sqlite" as const,
              },
              RegistryCoordinator: {
                type: "durable-object" as const,
                storage: "sqlite" as const,
              },
              ApprovalDO: {
                type: "durable-object" as const,
                storage: "sqlite" as const,
              },
            },
          }
        : {}),
      env:
        name === "disabled"
          ? {}
          : {
              ...Object.fromEntries(
                Object.entries(env).filter(
                  ([binding]) => name !== `missing-${binding}`,
                ),
              ),
              ...(name === "http-origin"
                ? { PUBLIC_ORIGIN: text("http://gateway.test") }
                : {}),
              ...(name === "malformed-webhook-secret"
                ? { APPROVAL_WEBHOOK_SECRET: text("whsec_not base64") }
                : {}),
              ...(name === "unknown-vault-version"
                ? { VAULT_CURRENT_VERSION: text("2") }
                : {}),
            },
    },
    dev: {
      outboundService: {
        type: "fetcher" as const,
        handler: () => {
          throw new Error("Production test attempted network");
        },
      },
    },
  }));
  mf = new Miniflare({ workers });
  const db = await mf.getD1Database("DB", "enabled");
  for (const file of (await readdir("packages/db/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort())
    for (const sql of (
      await readFile(`packages/db/migrations/${file}`, "utf8")
    ).split("--> statement-breakpoint"))
      if (sql.trim()) await db.prepare(sql).run();
  await provisionWorkspace(db, "production-test", "Synthetic");
  await repositories(db, workspaceScope("production-test")).agents.create({
    id: "production-agent",
    createdAt: Date.now(),
    name: "Synthetic",
    keyHash: await hashApiKey(key),
    keyPrefix: key.slice(0, 12),
  });
}, 60_000);
afterAll(async () => {
  await mf?.dispose();
  await rm(directory, { recursive: true, force: true });
});
it("checks the real Wrangler dry-run bundle and its binding output", () => {
  expect(output).toContain("--dry-run: exiting now.");
  for (const name of [
    "DB",
    "REGISTRY",
    "APPROVALS",
    "CONNECTORS",
    "OAUTH_KV",
    "EVENTS",
    "TOOL_LIMITER",
    "CLIENT_LIMITER",
    "AUTH_LIMITER",
    "AGENT_LIMITER",
  ])
    expect(output).toContain(`env.${name}`);
});
it("ships every binding, queue, migration and flag the boot check needs", async () => {
  const source = await readFile("apps/gateway/wrangler.jsonc", "utf8");
  // A duplicate key would silently win or lose, so count the top-level ones.
  const keys = [...source.matchAll(/^ {2}"([a-z0-9_]+)":/gm)].map((m) => m[1]);
  expect(new Set(keys).size).toBe(keys.length);
  const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ""));
  expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
  expect(config.kv_namespaces).toMatchObject([{ binding: "OAUTH_KV" }]);
  expect(config.queues.producers).toEqual([
    { binding: "EVENTS", queue: "toolyard-events" },
  ]);
  expect(config.queues.consumers).toMatchObject([
    { queue: "toolyard-events", dead_letter_queue: "toolyard-events-dlq" },
  ]);
  expect(
    config.ratelimits.map((limit: { name: string }) => limit.name),
  ).toContain("TOOL_LIMITER");
  // Each Durable Object class needs a binding and the migration that creates it.
  const classes = config.durable_objects.bindings.map(
    (binding: { class_name: string }) => binding.class_name,
  );
  expect(classes).toContain("ApprovalDO");
  expect(
    config.migrations
      .flatMap((m: { new_sqlite_classes: string[] }) => m.new_sqlite_classes)
      .sort(),
  ).toEqual(classes.sort());
  expect(config.migrations.map((m: { tag: string }) => m.tag)).toContain(
    "approvals-v1",
  );
});
it.each(["disabled", ...missing.map((name) => `missing-${name}`), ...invalid])(
  "fails closed with no-store for %s",
  async (name) => {
    const worker = await mf.getWorker(name);
    const response = await worker.fetch(
      `${name === "http-origin" ? "http" : "https"}://gateway.test/mcp`,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "gateway_unavailable" });
  },
);
it("serves an SDK tools/list through the composed production bundle without egress", async () => {
  const worker = await mf.getWorker("enabled");
  const client = new Client(
    { name: "production-local-test", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const localFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const response = await worker.fetch(request.url, {
      method: request.method,
      headers: {
        ...Object.fromEntries(request.headers),
        "CF-Connecting-IP": "203.0.113.10",
      },
      ...(request.body ? { body: await request.text() } : {}),
    });
    return new Response(response.body as unknown as BodyInit, {
      status: response.status,
      headers: Object.fromEntries(response.headers),
    });
  };
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://gateway.test/mcp"), {
        fetch: localFetch,
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    expect((await client.listTools()).tools).toEqual([]);
  } finally {
    await client.close();
  }
  const admin = await worker.fetch("https://gateway.test/admin/agents", {
    headers: {
      Authorization: `Bearer ${OWNER_TOKEN}`,
      "CF-Connecting-IP": "203.0.113.10",
    },
  });
  expect(admin.status).toBe(200);
  const metadata = await worker.fetch(
    "https://gateway.test/.well-known/oauth-protected-resource/mcp",
    { headers: { "CF-Connecting-IP": "203.0.113.10" } },
  );
  expect(await metadata.json()).toMatchObject({
    resource: "https://gateway.test/mcp",
  });
});
