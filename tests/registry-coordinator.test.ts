import { readdir, readFile } from "node:fs/promises";
import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  options: { delay?: number; upstream?: (request: Request) => Response } = {},
) {
  class TestCoordinator extends RegistryCoordinator {
    protected override readonly publishDelayMs = options.delay ?? 5;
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
  return new TestCoordinator(ctx, { DB: db } as unknown as RegistryBindings);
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
