import { readdir, readFile } from "node:fs/promises";
import type { D1Database } from "@cloudflare/workers-types";
import { build } from "esbuild";
import { Miniflare, Response as WorkerResponse } from "miniflare";
import { expect } from "vitest";
import { hashApiKey } from "../apps/gateway/src/app";
import {
  provisionWorkspace,
  repositories,
  workspaceScope,
} from "../packages/db/src/index";

export const GATEWAY_ORIGIN = "https://gateway.test";

/** Grants an agent exact-name access to the fake upstream's visible tools. */
export async function grantFakeTools(
  repo: ReturnType<typeof repositories>,
  agentId: string,
) {
  const profileId = `${agentId}-profile`;
  await repo.profiles.create(profileId, profileId);
  for (const toolGlob of ["echo", "zebra"])
    await repo.profiles.addRule({
      id: toolGlob,
      profileId,
      serverGlob: "*",
      toolGlob,
      effect: "allow",
      priority: 0,
    });
  await repo.profiles.assign(agentId, [profileId]);
}

export async function registryHarness(
  options: {
    grantDefaultAgent?: boolean;
    nativeLimiter?: boolean;
    approvals?: boolean;
    audit?: boolean;
    approvalTtlMs?: number;
    approvalHoldMs?: number;
    origin?: string;
    dashboard?: boolean;
  } = {},
) {
  const { grantDefaultAgent = false, nativeLimiter = false } = options;
  let mf: Miniflare;
  let db: D1Database;
  const token = `ty_test_${"a".repeat(43)}`;
  const headers = {
    // Cloudflare's edge always sets the client address.
    "CF-Connecting-IP": "203.0.113.10",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  async function bundle(entry: string) {
    const result = await build({
      entryPoints: [entry],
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
          contents: result.outputFiles[0]?.text ?? "",
        },
      },
    };
  }
  /** Exactly what the caller sends, plus the address Cloudflare would add. */
  async function raw(path: string, init: RequestInit = {}, isolate = "a") {
    const worker = await mf.getWorker(`isolate-${isolate}`);
    const merged = new Headers(init.headers);
    if (!merged.has("CF-Connecting-IP"))
      merged.set("CF-Connecting-IP", headers["CF-Connecting-IP"]);
    // Miniflare answers 403 itself to any foreign Origin, so a test of the gateway's
    // own check would pass without it. The fixture restores the header.
    const origin = merged.get("Origin");
    if (origin !== null) {
      merged.delete("Origin");
      merged.set("x-test-origin", origin);
    }
    return worker.fetch(`${options.origin ?? GATEWAY_ORIGIN}${path}`, {
      method: init.method ?? "GET",
      headers: Object.fromEntries(merged),
      redirect: "manual",
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
  }
  /** As the default agent, unless the caller overrides its headers. */
  function request(path: string, init: RequestInit = {}, isolate = "a") {
    const merged = new Headers(headers);
    new Headers(init.headers).forEach((value, name) => {
      merged.set(name, value);
    });
    return raw(path, { ...init, headers: merged }, isolate);
  }
  const admin = (path: string, body?: object, method = "POST", isolate = "a") =>
    request(
      `/admin${path}`,
      {
        method,
        headers: { "x-test-admin": "approved" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      isolate,
    );
  const list = async (isolate = "a", key = token) => {
    const response = await request(
      "/mcp",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      isolate,
    );
    const text = await response.text();
    if (response.status !== 200)
      throw new Error(`tools/list ${response.status}`);
    const json = text.startsWith("event:")
      ? JSON.parse(text.split("data: ")[1]?.split("\n")[0] ?? "{}")
      : JSON.parse(text);
    return json.result?.tools ?? [];
  };

  const [gateway, coordinator, fake] = await Promise.all([
    bundle("tests/fixtures/gateway-worker.ts"),
    bundle("tests/fixtures/registry-worker.ts"),
    bundle("tests/fixtures/upstream-worker.ts"),
  ]);
  const DB = {
    type: "d1" as const,
    name: "registry-db",
    id: "00000000-0000-0000-0000-000000000001",
  };
  const REGISTRY = {
    type: "durable-object" as const,
    worker: "coordinator",
    exportName: "TestRegistryCoordinator",
  };
  const DOWNSTREAM = { type: "worker" as const, worker: "fake" };
  const extraWorkers = [];
  if (options.dashboard) {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { join, resolve } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const directory = await mkdtemp(
      join(tmpdir(), "toolyard-dashboard-bundle-"),
    );
    let contents = "";
    try {
      await promisify(execFile)(
        resolve("node_modules/.bin/wrangler"),
        [
          "deploy",
          "--dry-run",
          "--config",
          resolve("apps/dashboard/wrangler.jsonc"),
          "--outdir",
          directory,
        ],
        { env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
      );
      contents = await readFile(join(directory, "worker.js"), "utf8");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    extraWorkers.push({
      config: {
        name: "dashboard",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        assets: {
          directory: resolve("apps/dashboard/.open-next/assets"),
          hasUserWorker: true,
        },
        manifest: {
          mainModule: "worker.js",
          modules: {
            "dashboard.js": { type: "esm" as const, contents },
            "worker.js": {
              type: "esm" as const,
              contents: `import worker from "./dashboard.js"; export {DOQueueHandler,DOShardedTagCache,BucketCachePurge} from "./dashboard.js"; export default {async fetch(incoming,env,ctx){if(new URL(incoming.url).pathname.startsWith("/_next/static/"))return env.ASSETS.fetch(incoming);const url=new URL(incoming.url);const request=new Request(new URL(url.pathname+url.search,env.PUBLIC_ORIGIN),incoming);request.headers.set("Host",new URL(env.PUBLIC_ORIGIN).host);request.headers.set("X-Forwarded-Host",new URL(env.PUBLIC_ORIGIN).host);request.headers.set("X-Forwarded-Proto","https");const origin=request.headers.get("x-test-origin");if(origin!==null){request.headers.delete("x-test-origin");request.headers.set("Origin",origin);}return worker.fetch(request,env,ctx);}};`,
            },
          },
        },
        env: {
          GATEWAY: { type: "worker" as const, worker: "isolate-a" },
          ASSETS: { type: "assets" as const },
          PUBLIC_ORIGIN: {
            type: "text" as const,
            value: options.origin ?? GATEWAY_ORIGIN,
          },
          GATEWAY_ADMIN_TOKEN: {
            type: "text" as const,
            value: `tyo_${"o".repeat(43)}`,
          },
        },
      },
    });
  }
  const logs: string[] = [];
  /** The public internet, as far as the gateway's own fetch can see. Anything that
   * isn't served here is refused and recorded, so no test can leave the machine.
   */
  const documents = new Map<string, object>();
  const refused: string[] = [];
  mf = new Miniflare({
    handleStructuredLogs: (entry) => {
      logs.push(JSON.stringify(entry));
    },
    workers: [
      ...extraWorkers,
      ...["a", "b", ...(nativeLimiter ? ["limited"] : [])].map((id) => ({
        config: {
          name: `isolate-${id}`,
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als", "global_fetch_strictly_public"],
          manifest: gateway,
          env: {
            DB,
            APPROVAL_HOLD_MS: {
              type: "text" as const,
              value: String(options.approvalHoldMs ?? 0),
            },
            PUBLIC_ORIGIN: {
              type: "text" as const,
              value: options.origin ?? GATEWAY_ORIGIN,
            },
            ...(options.audit
              ? {
                  EVENTS: { type: "queue" as const, name: "test-events" },
                  AUDIT: { type: "text" as const, value: "on" },
                }
              : {}),
            REGISTRY,
            CONNECTORS: {
              type: "durable-object" as const,
              worker: "coordinator",
              exportName: "ConnectorHub",
            },
            ...(options.approvals
              ? {
                  APPROVALS: {
                    type: "durable-object" as const,
                    worker: "coordinator",
                    exportName: "TestApprovalDO",
                  },
                }
              : {}),
            DOWNSTREAM,
            OAUTH_KV: { type: "kv" as const, id: "oauth" },
            ...(id === "limited"
              ? {
                  LIMITER_MODE: { type: "text" as const, value: "native" },
                  CLIENT_LIMITER: {
                    type: "rate-limit" as const,
                    namespace: "e2e-client",
                    simple: { limit: 600, period: 60 as const },
                  },
                  AUTH_LIMITER: {
                    type: "rate-limit" as const,
                    namespace: "e2e-auth",
                    simple: { limit: 10, period: 60 as const },
                  },
                  TOOL_LIMITER: {
                    type: "rate-limit" as const,
                    namespace: "e2e-tool",
                    simple: { limit: 10, period: 60 as const },
                  },
                  AGENT_LIMITER: {
                    type: "rate-limit" as const,
                    namespace: "e2e-agent",
                    simple: { limit: 2, period: 60 as const },
                  },
                }
              : {}),
          },
        },
        dev: {
          outboundService: {
            type: "fetcher" as const,
            handler: (request: { url: string }) => {
              const document = documents.get(request.url);
              if (document) return WorkerResponse.json(document);
              refused.push(request.url);
              return new WorkerResponse(null, { status: 403 });
            },
          },
        },
      })),
      {
        config: {
          name: "coordinator",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als"],
          manifest: coordinator,
          ...(options.audit
            ? {
                triggers: [
                  {
                    type: "queue" as const,
                    name: "test-events",
                    maxBatchSize: 1,
                    maxBatchTimeout: 0,
                  },
                ],
              }
            : {}),
          exports: {
            ConnectorHub: { type: "durable-object", storage: "sqlite" },
            TestApprovalDO: { type: "durable-object", storage: "sqlite" },
            TestRegistryCoordinator: {
              type: "durable-object",
              storage: "sqlite",
            },
          },
          env: {
            DB,
            APPROVAL_HOLD_MS: {
              type: "text" as const,
              value: String(options.approvalHoldMs ?? 0),
            },
            PUBLIC_ORIGIN: {
              type: "text" as const,
              value: options.origin ?? GATEWAY_ORIGIN,
            },
            APPROVAL_TTL_MS: {
              type: "text",
              value: String(options.approvalTtlMs ?? 1500),
            },
            DOWNSTREAM,
            REGISTRY,
            CONNECTORS: {
              type: "durable-object" as const,
              worker: "coordinator",
              exportName: "ConnectorHub",
            },
            ...(options.audit
              ? { EVENTS: { type: "queue" as const, name: "test-events" } }
              : {}),
          },
        },
      },
      {
        config: {
          name: "fake",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: fake,
          exports: {
            FakeUpstream: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            UPSTREAM: {
              type: "durable-object",
              worker: "fake",
              exportName: "FakeUpstream",
            },
          },
        },
      },
    ],
  });
  db = await mf.getD1Database("DB", "isolate-a");
  for (const file of (await readdir("packages/db/migrations"))
    .filter((file) => file.endsWith(".sql"))
    .sort())
    for (const sql of (
      await readFile(`packages/db/migrations/${file}`, "utf8")
    ).split("--> statement-breakpoint"))
      if (sql.trim()) await db.prepare(sql).run();
  await provisionWorkspace(db, "workspace-a", "Synthetic");
  await provisionWorkspace(db, "workspace-b", "Synthetic other");
  const repo = repositories(db, workspaceScope("workspace-a"));
  await repo.agents.create({
    id: "allowed-agent",
    name: "Synthetic",
    keyHash: await hashApiKey(token),
    keyPrefix: token.slice(0, 12),
    createdAt: 1,
  });
  if (grantDefaultAgent) await grantFakeTools(repo, "allowed-agent");
  const created = await admin("/servers", {
    id: "fake",
    slug: "demo",
    displayName: "Synthetic",
    transport: "http",
    url: "https://fake.example/mcp",
    authKind: "bearer",
    enabled: true,
  });
  expect(created.status, await created.text()).toBe(201);
  const stored = await admin(
    "/servers/fake/credential",
    { value: "fake-downstream-credential" },
    "PUT",
  );
  expect(stored.status, await stored.text()).toBe(200);

  return {
    mf,
    logs,
    db,
    token,
    headers,
    raw,
    request,
    admin,
    documents,
    refused,
    list,
    dispose: () => mf.dispose(),
  };
}
