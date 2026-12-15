import { readdir, readFile } from "node:fs/promises";
import { URL } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashApiKey } from "../apps/gateway/src/app";

import {
  provisionWorkspace,
  repositories,
  workspaceScope,
} from "../packages/db/src/index";
import { vault } from "../packages/vault/src/index";

import { grantFakeTools } from "./registry-harness";
import { runConformance } from "./run-conformance";

const token = `ty_test_${"a".repeat(43)}`;
const deniedToken = `ty_test_${"b".repeat(43)}`;
const otherToken = `ty_test_${"c".repeat(43)}`;
let mf: Miniflare;
let db: D1Database;
async function bundle(entry: string): Promise<string> {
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
  const output = result.outputFiles[0];
  if (!output) throw new Error("Missing bundle");
  return output.text;
}
const localFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const headers = new Headers(request.headers);
  // Cloudflare's edge always sets the client address; tests can override it.
  if (!headers.has("CF-Connecting-IP"))
    headers.set("CF-Connecting-IP", "203.0.113.10");
  const response = await mf.dispatchFetch(request.url, {
    method: request.method,
    headers: Object.fromEntries(headers),
    ...(request.body
      ? { body: new Uint8Array(await request.arrayBuffer()) }
      : {}),
  });
  return new Response(
    response.body ? new Uint8Array(await response.arrayBuffer()) : null,
    { status: response.status, headers: Object.fromEntries(response.headers) },
  );
};
async function client(key = token, mode: "auto" | "legacy" = "auto") {
  const instance = new Client(
    { name: "fake-agent", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await instance.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
      fetch: localFetch,
    }),
  );
  return instance;
}
beforeAll(async () => {
  const [gateway, downstream] = await Promise.all([
    bundle("tests/fixtures/gateway-worker.ts"),
    bundle("packages/testkit/src/fake-http.ts"),
  ]);
  const manifest = (contents: string) => ({
    mainModule: "worker.js",
    modules: { "worker.js": { type: "esm" as const, contents } },
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "gateway-test",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als"],
          manifest: manifest(gateway),
          env: {
            DB: { type: "d1", name: "test-db" },
            DOWNSTREAM: { type: "worker", worker: "fake-http" },
          },
        },
      },
      {
        config: {
          name: "fake-http",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: manifest(downstream),
        },
      },
    ],
  });
  db = await mf.getD1Database("DB", "gateway-test");
  const directory = new URL("../packages/db/migrations/", import.meta.url);
  for (const file of (await readdir(directory))
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    for (const statement of (
      await readFile(new URL(file, directory), "utf8")
    ).split("--> statement-breakpoint"))
      if (statement.trim()) await db.prepare(statement).run();
  }
  await provisionWorkspace(db, "workspace-a", "Fake workspace");
  await provisionWorkspace(db, "workspace-b", "Other fake workspace");
  const repo = repositories(db, workspaceScope("workspace-a"));
  for (const [id, key] of [
    ["allowed-agent", token],
    ["denied-agent", deniedToken],
  ] as const)
    await repo.agents.create({
      id,
      name: "Fake agent",
      keyHash: await hashApiKey(key),
      keyPrefix: key.slice(0, 12),
      createdAt: 1,
    });
  await grantFakeTools(repo, "allowed-agent");
  await repositories(db, workspaceScope("workspace-b")).agents.create({
    id: "other",
    name: "Fake other",
    keyHash: await hashApiKey(otherToken),
    keyPrefix: otherToken.slice(0, 12),
    createdAt: 1,
  });
  await repo.servers.create({
    id: "fake",
    slug: "demo",
    displayName: "Fake downstream",
    transport: "http",
    url: "https://fake.example/mcp",
    authKind: "bearer",
    enabled: true,
    createdAt: 1,
  });
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const envelope = await vault({
    currentVersion: 1,
    get: async () => key,
  }).seal(
    { workspaceId: "workspace-a", serverId: "fake", field: "bearer" },
    new TextEncoder().encode("fake-downstream-credential"),
  );
  await repo.secrets.put({ serverId: "fake", field: "bearer", ...envelope }, 1);
}, 30_000);
afterAll(async () => {
  await mf?.dispose();
});

describe("Worker gateway over real MCP HTTP", () => {
  it.each(["auto", "legacy"] as const)(
    "SDK %s client lists sorted prefixed tools and calls one through encrypted bearer injection",
    async (mode) => {
      const sdk = await client(token, mode);
      try {
        const result = await sdk.listTools();
        expect(result.tools.map((tool) => tool.name)).toEqual([
          "demo__echo",
          "demo__zebra",
        ]);
        if (mode === "auto")
          expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
        // Single-server mode has no change feed, so it must not promise one.
        expect(sdk.getServerCapabilities()?.tools?.listChanged).toBeUndefined();
        const call = await sdk.callTool({
          name: "demo__echo",
          arguments: { message: "fake greeting" },
        });
        expect(call.content).toEqual([{ type: "text", text: "fake greeting" }]);
        // Tool errors are results, not protocol failures: they pass through intact.
        const failed = await sdk.callTool({
          name: "demo__echo",
          arguments: { message: "synthetic-tool-error" },
        });
        expect(failed).toMatchObject({
          isError: true,
          content: [{ type: "text", text: "synthetic tool failure" }],
        });
      } finally {
        await sdk.close();
      }
    },
  );
  it("hides denied tools and prevents direct name guessing or cross-agent context bleed", async () => {
    const [allowed, denied] = await Promise.all([
      client(),
      client(deniedToken),
    ]);
    try {
      const [a, b] = await Promise.all([
        allowed.listTools(),
        denied.listTools(),
      ]);
      expect(a.tools).toHaveLength(2);
      expect(b.tools).toEqual([]);
      for (const sdk of [allowed, denied])
        await expect(
          sdk.callTool({ name: "demo__blocked", arguments: {} }),
        ).rejects.toThrow("Tool not found");
      await expect(
        denied.callTool({ name: "demo__echo", arguments: { message: "fake" } }),
      ).rejects.toThrow("Tool not found");
    } finally {
      await Promise.all([allowed.close(), denied.close()]);
    }
  });
  it("rejects missing, malformed, unknown and other-workspace API keys before proxying", async () => {
    for (const key of ["", "bad", `ty_test_${"z".repeat(43)}`, otherToken]) {
      const response = await localFetch("http://localhost/mcp", {
        method: "POST",
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).not.toContain(
        key || "fake-downstream-credential",
      );
    }
  });
  it("runs the official conformance active server suite with a pinned baseline", async () => {
    const result = await runConformance(localFetch, token);
    expect(result.code, result.output).toBe(0);
  }, 120_000);
  it("does not cache credentials or identities across requests, and sanitizes failures", async () => {
    const sdk = await client();
    try {
      await db
        .prepare(
          "UPDATE agents SET revoked_at = 2 WHERE workspace_id = ? AND id = ?",
        )
        .bind("workspace-a", "allowed-agent")
        .run();
      await expect(sdk.listTools()).rejects.toThrow();
      await db
        .prepare(
          "UPDATE agents SET revoked_at = NULL WHERE workspace_id = ? AND id = ?",
        )
        .bind("workspace-a", "allowed-agent")
        .run();
      await db
        .prepare("UPDATE servers SET url = ? WHERE workspace_id = ? AND id = ?")
        .bind("https://fake.example/failure", "workspace-a", "fake")
        .run();
      await expect(sdk.listTools()).rejects.toThrow("Downstream unavailable");
      const response = await localFetch("http://localhost/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const text = await response.text();
      expect(text).not.toContain("fake-downstream-credential");
      expect(text).not.toContain(token);
    } finally {
      await db
        .prepare("UPDATE servers SET url = ? WHERE workspace_id = ? AND id = ?")
        .bind("https://fake.example/mcp", "workspace-a", "fake")
        .run();
      await sdk.close();
    }
  });
  it("ships a production entry that fails closed until it is composed", async () => {
    const response = await localFetch("http://localhost/__production/mcp", {
      method: "POST",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "core_contract_unavailable",
    });
  });
});

it("sets no-store on successful protocol responses and accepts case-insensitive Bearer", async () => {
  const response = await localFetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Authorization: `bEaReR ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});
it("rejects unauthenticated GET/OPTIONS", async () => {
  for (const method of ["GET", "OPTIONS"]) {
    expect((await localFetch("http://localhost/mcp", { method })).status).toBe(
      401,
    );
  }
});
describe("rate limits", () => {
  const unknown = `ty_test_${"z".repeat(43)}`;
  const listing = (key: string, headers: Record<string, string>) =>
    localFetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  it("throttles every client before D1, valid key or not, with Retry-After", async () => {
    for (const key of [unknown, token]) {
      const response = await listing(key, {
        "x-test-limited": "CLIENT_LIMITER",
      });
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });
  it("spends the strict budget only on failed or missing credentials", async () => {
    const exhausted = { "x-test-limited": "AUTH_LIMITER" };
    for (const key of [unknown, "malformed"])
      expect((await listing(key, exhausted)).status).toBe(429);
    expect((await listing(token, exhausted)).status).toBe(200);
  });
  it("limits authenticated agents on their own budget", async () => {
    const exhausted = { "x-test-limited": "AGENT_LIMITER" };
    const response = await listing(token, exhausted);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect((await listing(unknown, exhausted)).status).toBe(401);
  });
  it("refuses requests without a usable client address instead of pooling them", async () => {
    // workerd itself supplies an address when the header is absent or empty; the
    // missing case is covered by the clientBucket unit tests.
    for (const address of ["unknown", "300.1.1.1"]) {
      const response = await listing(token, { "CF-Connecting-IP": address });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "client_address_unavailable",
      });
    }
  });
});
it.each([
  "{",
  "[]",
  JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
  "null",
  "x".repeat(70_000),
])(
  "rejects invalid JSON, empty and non-empty batches and oversized bodies",
  async (body) => {
    const response = await localFetch("http://localhost/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
    expect(response.status).toBe(body.length > 69_000 ? 413 : 400);
  },
);
it("fails closed for two servers, expired and undecryptable credentials", async () => {
  const repo = repositories(db, workspaceScope("workspace-a"));
  const sdk = await client();
  const original = await repo.secrets.get("fake", "bearer");
  if (!original) throw new Error("missing fixture");
  try {
    await repo.servers.create({
      id: "second",
      slug: "second",
      displayName: "Fake second",
      transport: "http",
      url: "https://second.example/mcp",
      authKind: "bearer",
      enabled: true,
      createdAt: 1,
    });
    await expect(sdk.listTools()).rejects.toThrow("Downstream unavailable");
    await repo.servers.remove("second");
    await repo.secrets.put({ ...original, expiresAt: 1 }, 2);
    await expect(sdk.listTools()).rejects.toThrow("Downstream unavailable");
    await repo.secrets.put({ ...original, wrappedDek: new Uint8Array(48) }, 3);
    await expect(sdk.listTools()).rejects.toThrow("Downstream unavailable");
  } finally {
    await repo.servers.remove("second");
    await repo.secrets.put(original, original.updatedAt);
    await sdk.close();
  }
});

it("caps upstream tool count and streamed result size through real HTTP", async () => {
  const sdk = await client();
  const setUrl = (path: string) =>
    db
      .prepare("UPDATE servers SET url = ? WHERE workspace_id = ? AND id = ?")
      .bind(`https://fake.example/${path}`, "workspace-a", "fake")
      .run();
  try {
    await setUrl("overflow");
    await expect(sdk.listTools()).rejects.toThrow("Downstream unavailable");
    await setUrl("large");
    await expect(
      sdk.callTool({ name: "demo__echo", arguments: {} }),
    ).rejects.toThrow("Downstream unavailable");
  } finally {
    await setUrl("mcp");
    await sdk.close();
  }
});
