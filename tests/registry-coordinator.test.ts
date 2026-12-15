import { readdir, readFile } from "node:fs/promises";
import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  maintainRegistry,
  type RegistryBindings,
  RegistryCoordinator,
  type RegistryRuntime,
} from "../apps/gateway/src/registry";
import {
  provisionWorkspace,
  repositories,
  workspaceScope,
} from "../packages/db/src/index";
import fakeUpstream from "../packages/testkit/src/fake-http";
import { vault } from "../packages/vault/src/index";

/** The coordinator runs here in Node against a local D1, so tests decide when
 * (and whether) each stream is read. Upstreams are synthetic egress doubles.
 */
let mf: Miniflare;
let db: D1Database;
const workspace = "workspace-a";
const keyring = {
  currentVersion: 1,
  get: () =>
    crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(7),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    ),
};
function coordinator(
  options: {
    delay?: number;
    resyncInterval?: number;
    upstream?: (request: Request) => Response | Promise<Response>;
    db?: D1Database;
  } = {},
) {
  class TestCoordinator extends RegistryCoordinator {
    protected override readonly publishDelayMs = options.delay ?? 5;
    protected override readonly resyncIntervalMs =
      options.resyncInterval ?? 2000;
    protected override runtime(): RegistryRuntime {
      return {
        core: { fingerprint: async () => "c".repeat(64) },
        keyring,
        egress: {
          resolve: async () => ["93.184.216.34"],
          fetch: async (request) =>
            options.upstream?.(request) ?? new Response(null, { status: 500 }),
        },
      };
    }
  }
  const ctx = {
    id: { name: workspace },
    waitUntil: (promise: Promise<unknown>) => void promise.catch(() => {}),
    storage: { setAlarm: async () => {} },
  } as unknown as DurableObjectState;
  return new TestCoordinator(ctx, {
    DB: options.db ?? db,
  } as unknown as RegistryBindings);
}
const call = (
  target: RegistryCoordinator,
  path: string,
  method = "POST",
  body?: object,
) =>
  target.fetch(
    new Request(`https://registry${path}`, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
const listen = (target: RegistryCoordinator, agent: string) =>
  call(target, "/listen", "POST", { agent });
const touch = (target: RegistryCoordinator) =>
  call(target, "/servers/fake", "PATCH", { displayName: "Synthetic" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function frames(response: Response, wait = 100): Promise<string[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing stream");
  const seen: string[] = [];
  const deadline = Date.now() + wait;
  for (;;) {
    const next = await Promise.race([
      reader.read(),
      sleep(Math.max(0, deadline - Date.now())).then(() => undefined),
    ]);
    if (!next) break;
    if (next.done) {
      seen.push("<closed>");
      break;
    }
    seen.push(new TextDecoder().decode(next.value));
  }
  reader.releaseLock();
  return seen;
}
/** The local D1, with statements matching `fails` rejected and `before` run
 * ahead of the first statement matching `before.match`. */
function interposedDb(hooks: {
  fails?: () => RegExp | undefined;
  before?: { match: RegExp; run: () => Promise<unknown> };
}): D1Database {
  let before = hooks.before;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (query: string) => {
        if (hooks.fails?.()?.test(query))
          throw new Error("synthetic D1 failure");
        const statement = target.prepare(query);
        const hook = before;
        if (!hook?.match.test(query)) return statement;
        before = undefined;
        const delayed = (bound: typeof statement) =>
          new Proxy(bound, {
            get(inner, name) {
              const value = Reflect.get(inner, name);
              if (typeof value !== "function") return value;
              if (name === "bind")
                return (...args: unknown[]) =>
                  delayed(value.apply(inner, args));
              return async (...args: unknown[]) => {
                await hook.run();
                return value.apply(inner, args);
              };
            },
          });
        return delayed(statement);
      };
    },
  });
}
const credential = async (serverId: string) =>
  repositories(db, workspaceScope(workspace)).secrets.put(
    {
      serverId,
      field: "bearer",
      ...(await vault(keyring).seal(
        { workspaceId: workspace, serverId, field: "bearer" },
        new TextEncoder().encode("fake-downstream-credential"),
      )),
    },
    1,
  );
async function agent(id: string) {
  const hash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  await repositories(db, workspaceScope(workspace)).agents.create({
    id,
    name: "Synthetic",
    keyHash: hash,
    keyPrefix: "ty_test_abcd",
    createdAt: 1,
  });
}

beforeAll(async () => {
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "coordinator-tests",
          compatibilityDate: "2026-12-01",
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents:
                  "export default { fetch() { return new Response(''); } }",
              },
            },
          },
          env: { DB: { type: "d1", name: "coordinator-db" } },
        },
      },
    ],
  });
  db = await mf.getD1Database("DB");
  const directory = new URL("../packages/db/migrations/", import.meta.url);
  for (const file of (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort())
    for (const sql of (await readFile(new URL(file, directory), "utf8")).split(
      "--> statement-breakpoint",
    ))
      if (sql.trim()) await db.prepare(sql).run();
  await provisionWorkspace(db, workspace, "Synthetic");
  const repo = repositories(db, workspaceScope(workspace));
  await repo.servers.create({
    id: "fake",
    slug: "demo",
    displayName: "Synthetic",
    transport: "http",
    url: "https://fake.example/mcp",
    authKind: "bearer",
    enabled: true,
    createdAt: 1,
  });
  for (let i = 0; i < 33; i++) await agent(`agent-${i}`);
}, 30_000);
afterAll(async () => {
  await mf?.dispose();
});

describe("registry fan-out streams", () => {
  it("caps streams per agent at four without affecting other agents", async () => {
    const target = coordinator();
    const open = await Promise.all(
      Array.from({ length: 4 }, () => listen(target, "agent-0")),
    );
    expect(open.map((response) => response.status)).toEqual([
      200, 200, 200, 200,
    ]);
    expect((await listen(target, "agent-0")).status).toBe(429);
    const other = await listen(target, "agent-1");
    expect(other.status).toBe(200);
    await Promise.all([...open, other].map((r) => r.body?.cancel()));
    // Closed streams free their slots.
    expect((await listen(target, "agent-0")).status).toBe(200);
  });
  it("caps a workspace at 128 streams", async () => {
    const target = coordinator();
    const open: Response[] = [];
    for (let i = 0; i < 32; i++)
      for (let j = 0; j < 4; j++) open.push(await listen(target, `agent-${i}`));
    expect(open.every((response) => response.status === 200)).toBe(true);
    expect((await listen(target, "agent-32")).status).toBe(429);
    await Promise.all(open.map((response) => response.body?.cancel()));
  });
  it("rejects unknown and revoked agents", async () => {
    const target = coordinator();
    expect((await listen(target, "nobody")).status).toBe(401);
    await agent("revoked-before");
    await db
      .prepare("UPDATE agents SET revoked_at = 1 WHERE id = 'revoked-before'")
      .run();
    expect((await listen(target, "revoked-before")).status).toBe(401);
  });
  it("coalesces a burst of changes into one notification", async () => {
    // A wide window keeps this independent of machine load: all five changes
    // land well inside it, and the read outlasts it.
    const target = coordinator({ delay: 1000 });
    const stream = await listen(target, "agent-2");
    await Promise.all(Array.from({ length: 5 }, () => touch(target)));
    const seen = await frames(stream, 1500);
    expect(
      seen.filter((frame) =>
        frame.includes("notifications/tools/list_changed"),
      ),
    ).toHaveLength(1);
    await stream.body?.cancel();
  });
  it("closes a consumer that stops reading instead of buffering for it", async () => {
    const target = coordinator({ delay: 1 });
    const slow = await listen(target, "agent-3");
    const fast = await listen(target, "agent-4");
    const fastReader = fast.body?.getReader();
    if (!fastReader) throw new Error("missing stream");
    let fastFrames = 0;
    const draining = (async () => {
      for (;;) {
        const next = await fastReader.read();
        if (next.done) return;
        fastFrames++;
      }
    })();
    // One delivery per change: wait until the reading stream sees each one, so
    // nothing coalesces. 16 frames fill the slow buffer; the next publish closes it.
    for (let i = 0; i < 18; i++) {
      const before = fastFrames;
      await touch(target);
      const deadline = Date.now() + 2000;
      while (fastFrames === before && Date.now() < deadline) await sleep(2);
    }
    const seen = await frames(slow, 200);
    expect(seen.at(-1)).toBe("<closed>");
    expect(seen.length).toBeLessThanOrEqual(17);
    expect(fastFrames).toBeGreaterThanOrEqual(18);
    await fastReader.cancel();
    await draining;
  });
  it("discards a disconnected consumer's undelivered frames and frees its slot", async () => {
    const target = coordinator({ delay: 1 });
    const disconnect = new AbortController();
    const open = () =>
      target.fetch(
        new Request("https://registry/listen", {
          method: "POST",
          body: JSON.stringify({ agent: "agent-6" }),
          signal: disconnect.signal,
        }),
      );
    const streams = await Promise.all(Array.from({ length: 4 }, open));
    expect((await listen(target, "agent-6")).status).toBe(429);
    disconnect.abort();
    // The connected frame was queued but never read; it must not be delivered.
    await expect(streams[0]?.body?.getReader().read()).rejects.toThrow(
      "stream_disconnected",
    );
    const next = await listen(target, "agent-6");
    expect(next.status).toBe(200);
    await next.body?.cancel();
  });
  it("closes a revoked agent's stream before the next notification", async () => {
    const target = coordinator({ delay: 1 });
    await agent("revoked-later");
    const stream = await listen(target, "revoked-later");
    await db
      .prepare("UPDATE agents SET revoked_at = 2 WHERE id = 'revoked-later'")
      .run();
    await touch(target);
    const seen = await frames(stream, 200);
    expect(seen.some((frame) => frame.includes("list_changed"))).toBe(false);
    expect(seen.at(-1)).toBe("<closed>");
  });
});

describe("revoked agent cleanup", () => {
  const day = 24 * 60 * 60 * 1000;
  const revokedAt = (id: string, at: number) =>
    db
      .prepare("UPDATE agents SET revoked_at = ? WHERE id = ?")
      .bind(at, id)
      .run();
  const eventCount = async (id: string) =>
    (
      await db
        .prepare(
          "SELECT count(*) AS count FROM agent_key_events WHERE agent_id = ?",
        )
        .bind(id)
        .first<{ count: number }>()
    )?.count;
  it("closes streams left open and purges only agents past retention", async () => {
    const repo = repositories(db, workspaceScope(workspace));
    const target = coordinator();
    for (const id of ["purge-old", "purge-recent", "purge-active"])
      await agent(id);
    const [old, active] = await Promise.all([
      listen(target, "purge-old"),
      listen(target, "purge-active"),
    ]);
    // Revoked behind the coordinator's back, so no disconnect was sent.
    await revokedAt("purge-old", Date.now() - 31 * day);
    await revokedAt("purge-recent", Date.now() - 29 * day);
    expect((await call(target, "/health")).status).toBe(200);
    expect((await frames(old)).at(-1)).toBe("<closed>");
    expect(await frames(active, 50)).not.toContain("<closed>");
    expect(await repo.agents.get("purge-old")).toBeUndefined();
    expect(await eventCount("purge-old")).toBe(0);
    expect(await repo.agents.get("purge-recent")).toBeDefined();
    expect(await eventCount("purge-recent")).toBe(1);
    expect(await repo.agents.get("purge-active")).toBeDefined();
    await active.body?.cancel();
  });
  it("logs a failed cleanup and still probes servers", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let probes = 0;
    const target = coordinator({
      db: interposedDb({ fails: () => /delete from "agents"/i }),
      upstream: () => {
        probes++;
        return new Response(null, { status: 500 });
      },
    });
    await credential("fake");
    try {
      expect((await call(target, "/health")).status).toBe(200);
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining("registry.agents.cleanup_failed"),
      );
      expect(probes).toBeGreaterThan(0);
    } finally {
      logged.mockRestore();
      await db.prepare("DELETE FROM server_health").run();
    }
  });
});

describe("fan-out beyond D1's bound-parameter limit", () => {
  it("delivers to every one of 128 agents' streams", async () => {
    // One stream per agent: more distinct agents than D1 accepts bound parameters.
    for (let i = 0; i < 128; i++) await agent(`wide-${i}`);
    const target = coordinator({ delay: 1 });
    const logged = vi.spyOn(console, "error");
    const streams = [];
    for (let i = 0; i < 128; i++) {
      const response = await listen(target, `wide-${i}`);
      expect(response.status).toBe(200);
      streams.push(response);
    }
    expect((await touch(target)).status).toBe(200);
    const seen = await Promise.all(streams.map((s) => frames(s, 1000)));
    const notified = seen.filter((frames) =>
      frames.some((frame) =>
        frame.includes("notifications/tools/list_changed"),
      ),
    );
    expect(notified).toHaveLength(128);
    expect(seen.some((frames) => frames.includes("<closed>"))).toBe(false);
    // Delivered because the check succeeded, not through the failure path.
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
    await Promise.all(streams.map((s) => s.body?.cancel()));
  });
  it("keeps streams open and logs when the revocation check fails", async () => {
    let failing = false;
    const target = coordinator({
      delay: 1,
      db: interposedDb({
        fails: () => (failing ? /json_each/ : undefined),
      }),
    });
    const stream = await listen(target, "agent-5");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failing = true;
      expect((await touch(target)).status).toBe(200);
      const seen = await frames(stream, 300);
      expect(seen.some((frame) => frame.includes("list_changed"))).toBe(true);
      expect(seen).not.toContain("<closed>");
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining("registry.fanout.revocation_check_failed"),
      );
    } finally {
      failing = false;
      logged.mockRestore();
      await stream.body?.cancel();
    }
  });
});

describe("server updates", () => {
  it("answers 409 when a concurrent write wins the endpoint compare-and-swap", async () => {
    const repo = repositories(db, workspaceScope(workspace));
    await repo.servers.create({
      id: "contested",
      slug: "contested",
      displayName: "Synthetic",
      transport: "http",
      url: "https://fake.example/mcp",
      authKind: "bearer",
      enabled: false,
      createdAt: 1,
    });
    // Another writer moves the endpoint between the coordinator's read and its
    // guarded update.
    const target = coordinator({
      db: interposedDb({
        before: {
          match: /^update "servers"/i,
          run: () =>
            db
              .prepare(
                "UPDATE servers SET url = 'https://moved.example/mcp' WHERE id = 'contested'",
              )
              .run(),
        },
      }),
    });
    const response = await call(target, "/servers/contested", "PATCH", {
      displayName: "Renamed",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "conflict",
      updated: false,
    });
    expect(await repo.servers.get("contested")).toMatchObject({
      displayName: "Synthetic",
      url: "https://moved.example/mcp",
    });
    await repo.servers.remove("contested");
  });
});

describe("upstream change coalescing", () => {
  it("folds a burst of upstream list_changed notices into at most two syncs", async () => {
    const repo = repositories(db, workspaceScope(workspace));
    await repo.servers.create({
      id: "watched",
      slug: "watched",
      displayName: "Synthetic",
      transport: "http",
      url: "https://fake.example/mcp",
      authKind: "bearer",
      enabled: true,
      createdAt: 1,
    });
    await credential("watched");
    let lists = 0;
    const target = coordinator({
      resyncInterval: 1500,
      upstream: async (request) => {
        if (request.method === "POST") {
          const body = (await request.clone().json()) as { method?: string };
          if (body.method === "tools/list") lists++;
        }
        return fakeUpstream.fetch(request);
      },
    });
    const upstream = (path: string) =>
      fakeUpstream.fetch(
        new Request(`https://fake.example${path}`, {
          headers: { Authorization: "Bearer fake-downstream-credential" },
        }),
      );
    try {
      expect((await call(target, "/servers/watched/sync")).status).toBe(200);
      await expect
        .poll(
          async () =>
            (
              (await (await upstream("/__listeners")).json()) as {
                modern: number;
              }
            ).modern,
          { timeout: 5000 },
        )
        .toBeGreaterThanOrEqual(1);
      const baseline = lists;
      for (let i = 0; i < 10; i++) await upstream(`/__change?text=burst-${i}`);
      // The trailing sync sees the last change.
      await expect
        .poll(
          async () =>
            (await repo.catalog.list("watched")).some((tool) =>
              tool.definition.includes("burst-9"),
            ),
          { timeout: 5000 },
        )
        .toBe(true);
      // Outlast the window, so an extra trailing sync would be counted.
      await sleep(2000);
      expect(lists - baseline).toBeGreaterThanOrEqual(1);
      expect(lists - baseline).toBeLessThanOrEqual(2);
      // A change after the window is not swallowed.
      const settled = lists;
      await upstream("/__change?text=later");
      await expect
        .poll(
          async () =>
            (await repo.catalog.list("watched")).some((tool) =>
              tool.definition.includes("later"),
            ),
          { timeout: 5000 },
        )
        .toBe(true);
      expect(lists - settled).toBe(1);
    } finally {
      // Deleting stops the watch and any pending resync.
      await call(target, "/servers/watched", "DELETE");
    }
  });
});

describe("server health accounting", () => {
  it("counts upstream failures but not local ones", async () => {
    const repo = repositories(db, workspaceScope(workspace));
    const target = coordinator({
      upstream: () => new Response(null, { status: 500 }),
    });
    await repo.secrets.remove("fake", "bearer");
    // No stored credential is a local fault: the upstream was never contacted.
    expect((await call(target, "/servers/fake/sync")).status).toBe(503);
    expect(await repo.catalog.health("fake")).toBeNull();
    await repo.secrets.put(
      {
        serverId: "fake",
        field: "bearer",
        ...(await vault(keyring).seal(
          { workspaceId: workspace, serverId: "fake", field: "bearer" },
          new TextEncoder().encode("fake-downstream-credential"),
        )),
      },
      1,
    );
    expect((await call(target, "/servers/fake/sync")).status).toBe(503);
    expect(await repo.catalog.health("fake")).toMatchObject({
      failures: 1,
      status: "degraded",
    });
  });
});

it("probes every maintenance workspace even when one fails", async () => {
  const probed: string[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async () => {
        probed.push(name);
        return new Response(null, { status: name === "bad" ? 503 : 200 });
      },
    }),
  } as unknown as DurableObjectNamespace;
  await expect(
    maintainRegistry({
      DB: db,
      REGISTRY: namespace,
      MAINTENANCE_WORKSPACES: "bad,good-1,good-2",
    }),
  ).rejects.toBeInstanceOf(AggregateError);
  expect(probed.sort()).toEqual(["bad", "good-1", "good-2"]);
});
