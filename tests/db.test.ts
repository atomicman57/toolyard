import { readdir, readFile } from "node:fs/promises";
import { URL } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InvalidMembershipError,
  LIMITS,
  type NewSecret,
  provisionWorkspace,
  repositories,
  TOOL_VERSION_HISTORY,
  type WorkspaceScope,
  workspaceScope,
} from "../packages/db/src/index";
import { vault } from "../packages/vault/src/index";

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "db-tests",
        compatibilityDate: "2026-12-01",
        manifest: {
          mainModule: "worker.js",
          modules: {
            "worker.js": {
              type: "esm",
              contents:
                "export default { fetch() { return new Response('local'); } }",
            },
          },
        },
        env: { DB: { type: "d1", name: "test-db" } },
      },
    },
  ],
});
let db: D1Database;
let a: ReturnType<typeof repositories>;
let b: ReturnType<typeof repositories>;
const server = (id: string, slug = id) => ({
  id,
  slug,
  displayName: "Fake server",
  transport: "http" as const,
  url: "https://fake.example/mcp",
  authKind: "bearer" as const,
  createdAt: 1,
});
const secret = (serverId: string): NewSecret => ({
  serverId,
  field: "bearer",
  ciphertext: new TextEncoder().encode("fake-ciphertext"),
  iv: new Uint8Array(12).fill(1),
  wrappedDek: new Uint8Array(48).fill(1),
  wrapIv: new Uint8Array(12).fill(2),
  keyVersion: 1,
});
beforeAll(async () => {
  db = await mf.getD1Database("DB");
  const directory = new URL("../packages/db/migrations/", import.meta.url);
  for (const filename of (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const migration = await readFile(new URL(filename, directory), "utf8");
    for (const statement of migration.split("--> statement-breakpoint"))
      if (statement.trim()) await db.prepare(statement).run();
    if (filename === "0000_initial.sql") {
      await db
        .prepare(
          "INSERT INTO workspaces (id, name) VALUES ('migration-fixture', 'Synthetic')",
        )
        .run();
      await db
        .prepare(
          "INSERT INTO servers (workspace_id,id,slug,display_name,transport,url,auth_kind,created_at) VALUES ('migration-fixture','server','server','Synthetic','http','https://example.com','none',1)",
        )
        .run();
      await db
        .prepare(
          "INSERT INTO secrets (workspace_id,server_id,field,ciphertext,iv,wrapped_dek,wrap_iv,key_version,updated_at) VALUES ('migration-fixture','server','bearer',zeroblob(16),zeroblob(12),zeroblob(48),zeroblob(12),1,1)",
        )
        .run();
    }
  }
  await provisionWorkspace(db, "workspace-a", "Fake A");
  await provisionWorkspace(db, "workspace-b", "Fake B");
  a = repositories(db, workspaceScope("workspace-a"));
  b = repositories(db, workspaceScope("workspace-b"));
}, 30_000);
afterAll(async () => {
  await mf.dispose();
});
describe("D1 scoped repositories", () => {
  it("migrates existing envelopes without data loss and initializes rotation time", async () => {
    const row = await repositories(
      db,
      workspaceScope("migration-fixture"),
    ).secrets.get("server", "bearer");
    expect(row?.ciphertext).toEqual(new Uint8Array(16));
    expect(row?.wrappedDek).toEqual(new Uint8Array(48));
    expect(row?.rotatedAt).toBeNull();
    expect(row?.updatedAt).toBe(1);
  });
  it("isolates every server read, update and delete, even with shared IDs", async () => {
    await a.servers.create(server("shared", "a"));
    await b.servers.create(server("shared", "b"));
    await b.servers.create(server("b-only"));
    expect((await a.servers.list()).map((s) => s.slug)).toEqual(["a"]);
    expect((await b.servers.list()).map((s) => s.slug)).toEqual([
      "b",
      "b-only",
    ]);
    expect(await a.servers.get("b-only")).toBeUndefined();
    expect(await a.servers.setEnabled("b-only", true)).toBe(false);
    expect(await a.servers.remove("b-only")).toBe(false);
    expect(await a.servers.setEnabled("shared", true)).toBe(true);
    expect((await b.servers.get("shared"))?.enabled).toBe(false);
    expect(await a.servers.remove("shared")).toBe(true);
    expect(await b.servers.get("shared")).toBeDefined();
  });
  it("enforces unique slugs per workspace and rejects invalid transport/auth data", async () => {
    await a.servers.create(server("unique-a", "unique"));
    await b.servers.create(server("unique-b", "unique"));
    await expect(
      a.servers.create(server("collision", "unique")),
    ).rejects.toThrow("write_failed");
    await expect(
      a.servers.create({ ...server("invalid"), url: null }),
    ).rejects.toThrow("write_failed");
    await expect(
      a.servers.create({
        ...server("invalid-auth"),
        authKind: "invalid" as "none",
      }),
    ).rejects.toThrow("write_failed");
  });
  it("isolates secret reads, writes, deletion and rotation; FK rejects cross-workspace ownership", async () => {
    await b.secrets.put(secret("b-only"), 1);
    expect(await a.secrets.get("b-only", "bearer")).toBeUndefined();
    expect(await a.secrets.remove("b-only", "bearer")).toBe(false);
    await expect(a.secrets.put(secret("b-only"), 2)).rejects.toThrow(
      "write_failed",
    );
    const previous = await b.secrets.get("b-only", "bearer");
    expect(previous).toBeDefined();
    if (!previous) throw new Error("missing fixture");
    const next = {
      wrappedDek: new Uint8Array(48).fill(3),
      wrapIv: new Uint8Array(12).fill(3),
      keyVersion: 2,
    };
    expect(await a.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    expect(
      await b.secrets.rewrap("b-only", "bearer", previous, next, 1234),
    ).toBe(true);
    const rotated = await b.secrets.get("b-only", "bearer");
    expect(rotated?.ciphertext).toEqual(previous.ciphertext);
    expect(rotated?.iv).toEqual(previous.iv);
    expect(rotated?.keyVersion).toBe(2);
    expect(rotated?.updatedAt).toBe(1);
    expect(rotated?.rotatedAt).toBe(1234);
    expect(await b.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    // Credential refresh changes wrappedDek even if its timestamp/version is unchanged.
    await b.secrets.put(
      {
        ...secret("b-only"),
        wrappedDek: new Uint8Array(48).fill(4),
      },
      1,
    );
    expect(await b.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    expect((await b.secrets.get("b-only", "bearer"))?.wrappedDek).toEqual(
      new Uint8Array(48).fill(4),
    );
    expect(await b.secrets.remove("b-only", "bearer")).toBe(true);
    expect(await b.secrets.get("b-only", "bearer")).toBeUndefined();
  });
  it("upserts secrets without trusting a supplied workspace and cascades only within scope", async () => {
    await a.servers.create(server("cascade"));
    await b.servers.create(server("cascade"));
    await a.secrets.put(
      { ...secret("cascade"), ...{ workspaceId: "workspace-b" } },
      1,
    );
    expect(await b.secrets.get("cascade", "bearer")).toBeUndefined();
    await b.secrets.put(secret("cascade"), 1);
    await a.secrets.put(
      {
        ...secret("cascade"),
        ciphertext: new TextEncoder().encode("fake-updated-ciphertext"),
      },
      2,
    );
    expect((await a.secrets.get("cascade", "bearer"))?.updatedAt).toBe(2);
    await a.servers.remove("cascade");
    expect(await a.secrets.get("cascade", "bearer")).toBeUndefined();
    expect(await b.secrets.get("cascade", "bearer")).toBeDefined();
  });
  it("rejects forged scopes and invalid workspace names", async () => {
    const scope = workspaceScope("workspace-a");
    for (const forged of [{ workspaceId: "workspace-a" }, { ...scope }])
      expect(() => repositories(db, forged as WorkspaceScope)).toThrow(
        "invalid_scope",
      );
    for (const name of ["", "   ", "x".repeat(129)])
      await expect(
        provisionWorkspace(db, "invalid-name", name),
      ).rejects.toThrow("invalid_workspace_name");
  });
  it.each(["iv", "wrapIv", "wrappedDek"] as const)(
    "enforces %s length in D1",
    async (field) => {
      await expect(
        b.secrets.put({ ...secret("cascade"), [field]: new Uint8Array(11) }, 1),
      ).rejects.toThrow("write_failed");
    },
  );
  it("rejects unsafe server URLs at the repository boundary", async () => {
    await expect(
      a.servers.create({ ...server("unsafe"), url: "https://127.0.0.1" }),
    ).rejects.toThrow("write_failed");
  });
  it("round-trips and rewraps a real vault envelope through D1", async () => {
    const key = () =>
      crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
    const keys = new Map([
      [1, await key()],
      [2, await key()],
    ]);
    const get = async (version: number) => {
      const found = keys.get(version);
      if (!found) throw new Error("retired key");
      return found;
    };
    await a.servers.create(server("vault-integration"));
    const context = {
      workspaceId: "workspace-a",
      serverId: "vault-integration",
      field: "bearer",
    };
    const plaintext = new TextEncoder().encode("synthetic credential");
    await a.secrets.put(
      {
        ...context,
        ...(await vault({ currentVersion: 1, get }).seal(context, plaintext)),
      },
      10,
    );
    const previous = await a.secrets.get(context.serverId, context.field);
    if (!previous) throw new Error("missing envelope");
    const next = await vault({ currentVersion: 2, get }).rewrap(
      context,
      previous,
    );
    expect(
      await a.secrets.rewrap(
        context.serverId,
        context.field,
        previous,
        next,
        20,
      ),
    ).toBe(true);
    const stored = await a.secrets.get(context.serverId, context.field);
    if (!stored) throw new Error("missing rotated envelope");
    keys.delete(1);
    expect(
      await vault({ currentVersion: 2, get }).open(context, stored),
    ).toEqual(plaintext);
    expect(stored.ciphertext).toEqual(previous.ciphertext);
    expect(stored.iv).toEqual(previous.iv);
    expect(stored.rotatedAt).toBe(20);
    expect(stored.updatedAt).toBe(10);
    expect(
      await b.secrets.get(context.serverId, context.field),
    ).toBeUndefined();
  });
  it("sanitizes database errors and rejects empty or malformed scopes", async () => {
    for (const value of ["", "../other", "a b"])
      expect(() => workspaceScope(value)).toThrow("invalid_scope");
    await expect(
      provisionWorkspace(db, "workspace-a", "Fake duplicate"),
    ).rejects.toMatchObject({ code: "write_failed" });
  });
});

it("validates written and enabled URLs, but lets legacy unsafe rows be renamed or disabled", async () => {
  await a.servers.create(server("updates"));
  await expect(
    a.servers.update("updates", { url: "https://x.lan" }),
  ).rejects.toThrow("write_failed");
  expect(
    await a.servers.update("missing", { url: "https://example.com" }),
  ).toBe(false);
  expect(await b.servers.update("updates", { enabled: true })).toBe(false);
  await db
    .prepare("UPDATE servers SET url = ? WHERE workspace_id = ? AND id = ?")
    .bind("https://x.local", "workspace-a", "updates")
    .run();
  await expect(a.servers.setEnabled("updates", true)).rejects.toThrow(
    "write_failed",
  );
  await expect(
    a.servers.update("updates", { displayName: "Renamed", enabled: true }),
  ).rejects.toThrow("write_failed");
  // Taking an unsafe legacy row offline must never be blocked by its own URL.
  expect(await a.servers.setEnabled("updates", false)).toBe(true);
  expect(
    await a.servers.update("updates", {
      displayName: "Renamed",
      enabled: false,
    }),
  ).toBe(true);
  expect((await a.servers.get("updates"))?.displayName).toBe("Renamed");
  expect(
    await a.servers.update("updates", { url: "https://safe.example/mcp" }),
  ).toBe(true);
  expect(await a.servers.setEnabled("updates", true)).toBe(true);
  await expect(
    db
      .prepare(
        "UPDATE servers SET url = 'http://example.com' WHERE id = 'updates'",
      )
      .run(),
  ).rejects.toThrow();
});
it("SQL rejects text envelopes even with the correct byte lengths", async () => {
  await a.servers.create(server("blob-types"));
  await a.secrets.put(secret("blob-types"), 1);
  for (const [column, length] of [
    ["iv", 12],
    ["wrap_iv", 12],
    ["wrapped_dek", 48],
    ["ciphertext", 16],
  ] as const) {
    await expect(
      db
        .prepare(
          `UPDATE secrets SET ${column} = ? WHERE workspace_id = ? AND server_id = ?`,
        )
        .bind("x".repeat(length), "workspace-a", "blob-types")
        .run(),
    ).rejects.toThrow();
  }
  const previous = await a.secrets.get("blob-types", "bearer");
  if (!previous) throw new Error("missing fixture");
  await a.secrets.rewrap("blob-types", "bearer", previous, {
    ...previous,
    keyVersion: 2,
  });
  const rotated = await a.secrets.get("blob-types", "bearer");
  if (!rotated) throw new Error("missing fixture");
  await expect(
    a.secrets.rewrap("blob-types", "bearer", rotated, previous),
  ).rejects.toThrow("write_failed");
  expect((await a.secrets.get("blob-types", "bearer"))?.keyVersion).toBe(2);
});

describe("endpoint changes", () => {
  const catalogRow = (name: string) => ({
    name,
    fingerprint: "a".repeat(64),
    definition: JSON.stringify({ name, inputSchema: { type: "object" } }),
  });
  async function seeded(id: string) {
    await a.servers.create(server(id));
    await a.secrets.put(secret(id), 1);
    await a.catalog.sync(id, [catalogRow("echo")], 1);
    await a.catalog.failure(id, 2);
  }
  it("keeps the credential on a same-origin move but clears catalog and health", async () => {
    await seeded("same-origin");
    expect(
      await a.servers.update("same-origin", {
        url: "https://fake.example:443/other",
      }),
    ).toBe(true);
    expect(await a.secrets.get("same-origin", "bearer")).toBeDefined();
    expect(await a.catalog.list("same-origin")).toEqual([]);
    expect(await a.catalog.health("same-origin")).toBeNull();
  });
  it("deletes the credential with the catalog when the origin changes", async () => {
    await seeded("cross-origin");
    expect(
      await a.servers.update("cross-origin", {
        url: "https://elsewhere.example/mcp",
      }),
    ).toBe(true);
    expect(await a.secrets.get("cross-origin", "bearer")).toBeUndefined();
    expect(await a.catalog.list("cross-origin")).toEqual([]);
    expect(await a.catalog.health("cross-origin")).toBeNull();
    // Renames and toggles leave everything in place.
    await a.secrets.put(secret("cross-origin"), 2);
    await a.catalog.sync("cross-origin", [catalogRow("echo")], 3);
    expect(
      await a.servers.update("cross-origin", { displayName: "Renamed" }),
    ).toBe(true);
    expect(await a.secrets.get("cross-origin", "bearer")).toBeDefined();
    expect(await a.catalog.list("cross-origin")).toHaveLength(1);
  });
  it("treats a switch to connector transport as leaving the origin", async () => {
    await seeded("to-connector");
    expect(
      await a.servers.update("to-connector", {
        transport: "connector",
        url: null,
        connectorId: "synthetic-connector",
      }),
    ).toBe(true);
    expect(await a.servers.get("to-connector")).toMatchObject({
      transport: "connector",
      url: null,
      connectorId: "synthetic-connector",
    });
    expect(await a.secrets.get("to-connector", "bearer")).toBeUndefined();
    // The CHECK constraint still rejects a half-converted row.
    await expect(
      a.servers.update("to-connector", { transport: "http" }),
    ).rejects.toThrow("write_failed");
  });
  it("only writes supplied fields and reports a missing row", async () => {
    await a.servers.create(server("partial"));
    expect(await a.servers.update("partial", {})).toBe(true);
    expect(await a.servers.update("partial", { enabled: true })).toBe(true);
    expect(await a.servers.get("partial")).toMatchObject({
      enabled: true,
      displayName: "Fake server",
      url: "https://fake.example/mcp",
    });
    expect(await a.servers.update("absent", { enabled: true })).toBe(false);
    expect(await a.servers.setEnabled("absent", true)).toBe(false);
  });
});
it("allows a same-version rewrap and rejects only downgrades", async () => {
  await a.servers.create(server("same-version"));
  await a.secrets.put(secret("same-version"), 1);
  const current = await a.secrets.get("same-version", "bearer");
  if (!current) throw new Error("missing fixture");
  expect(
    await a.secrets.rewrap("same-version", "bearer", current, {
      ...current,
      wrapIv: new Uint8Array(12).fill(9),
    }),
  ).toBe(true);
  expect((await a.secrets.get("same-version", "bearer"))?.wrapIv).toEqual(
    new Uint8Array(12).fill(9),
  );
});
it("keeps a bounded definition history per tool", async () => {
  await a.servers.create(server("history"));
  for (let version = 0; version < TOOL_VERSION_HISTORY + 4; version++)
    await a.catalog.sync(
      "history",
      [
        {
          name: "echo",
          fingerprint: version.toString(16).padStart(64, "0"),
          definition: JSON.stringify({
            name: "echo",
            description: `${version}`,
          }),
        },
      ],
      version,
    );
  const versions = await a.catalog.versions("history", "echo");
  expect(versions).toHaveLength(TOOL_VERSION_HISTORY);
  expect(versions[0]?.observedAt).toBe(TOOL_VERSION_HISTORY + 3);
});
it("keeps a reverted definition as the newest version instead of pruning it", async () => {
  await a.servers.create(server("revert"));
  const observe = (fingerprint: string, at: number) =>
    a.catalog.sync(
      "revert",
      [
        {
          name: "echo",
          fingerprint: fingerprint.padStart(64, "0"),
          definition: JSON.stringify({
            name: "echo",
            description: fingerprint,
          }),
        },
      ],
      at,
    );
  // The original definition, then a full history of others, then a revert.
  await observe("a", 0);
  for (let i = 1; i < TOOL_VERSION_HISTORY; i++) await observe(`b${i}`, i);
  await observe("a", TOOL_VERSION_HISTORY);
  await observe("c", TOOL_VERSION_HISTORY + 1);
  const versions = await a.catalog.versions("revert", "echo");
  expect(versions).toHaveLength(TOOL_VERSION_HISTORY);
  expect(versions[1]).toEqual({
    fingerprint: "a".padStart(64, "0"),
    observedAt: TOOL_VERSION_HISTORY,
  });
  // The oldest other definition went instead.
  expect(versions.map((v) => v.fingerprint)).not.toContain(
    "b1".padStart(64, "0"),
  );
  await a.servers.remove("revert");
});
it("enforces catalog quotas per server and per workspace", async () => {
  const tool = (name: string, bytes = 0) => ({
    name,
    fingerprint: "b".repeat(64),
    definition: JSON.stringify({ name, description: "x".repeat(bytes) }),
  });
  await a.servers.create(server("quota-a"));
  await a.servers.create(server("quota-b"));
  await expect(
    a.catalog.sync(
      "quota-a",
      Array.from({ length: 257 }, (_, i) => tool(`t${i}`)),
      1,
    ),
  ).rejects.toThrow("invalid_catalog");
  await expect(
    a.catalog.sync("quota-a", [tool("dup"), tool("dup")], 1),
  ).rejects.toThrow("invalid_catalog");
  await a.catalog.sync(
    "quota-a",
    Array.from({ length: 200 }, (_, i) => tool(`t${i}`)),
    1,
  );
  // 200 + 57 > 256 across the workspace, even though each server is under it.
  await expect(
    a.catalog.sync(
      "quota-b",
      Array.from({ length: 57 }, (_, i) => tool(`u${i}`)),
      1,
    ),
  ).rejects.toThrow("invalid_catalog");
  await expect(
    a.catalog.sync("quota-b", [tool("big", 1024 * 1024)], 1),
  ).rejects.toThrow("invalid_catalog");
  await a.servers.remove("quota-a");
  await a.servers.remove("quota-b");
});
it("reports active agents in one read, excluding revoked and foreign ones", async () => {
  for (const [repo, id] of [
    [a, "active-1"],
    [a, "revoked-1"],
    [b, "foreign-1"],
  ] as const)
    await repo.agents.create({
      id,
      name: "Synthetic",
      keyHash: Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)),
        ),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join(""),
      keyPrefix: "ty_test_abcd",
      createdAt: 1,
    });
  await db
    .prepare("UPDATE agents SET revoked_at = 1 WHERE id = 'revoked-1'")
    .run();
  expect(
    await a.agents.active(["active-1", "revoked-1", "foreign-1", "active-1"]),
  ).toEqual(new Set(["active-1"]));
  expect(await a.agents.active([])).toEqual(new Set());
});
describe("agent key changes", () => {
  const keyHash = (seed: string) =>
    Buffer.from(seed).toString("hex").padEnd(64, "0");
  /** The local D1, with `race` run just before the next batch commits. */
  const racing = (race: () => Promise<unknown>) =>
    new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property === "batch")
          return async (...args: Parameters<D1Database["batch"]>) => {
            await race();
            return target.batch(...args);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  it("audits a rotation or revocation only when its guarded update lands", async () => {
    await a.agents.create({
      id: "raced",
      name: "Synthetic",
      keyHash: keyHash("raced"),
      keyPrefix: "ty_live_aaaa",
      createdAt: 1,
    });
    const before = await a.agents.events("raced");
    // A concurrent revoke lands between the read and the batch.
    const raced = repositories(
      racing(() =>
        db.prepare("UPDATE agents SET revoked_at = 5 WHERE id = 'raced'").run(),
      ),
      workspaceScope("workspace-a"),
    );
    expect(
      await raced.agents.rotate(
        "raced",
        { keyHash: keyHash("raced-next"), keyPrefix: "ty_live_bbbb" },
        6,
      ),
    ).toBe(false);
    expect(await a.agents.events("raced")).toEqual(before);
    expect((await a.agents.get("raced"))?.keyPrefix).toBe("ty_live_aaaa");
    // An uncontested change still writes its event in the same batch.
    await a.agents.create({
      id: "calm",
      name: "Synthetic",
      keyHash: keyHash("calm"),
      keyPrefix: "ty_live_cccc",
      createdAt: 1,
    });
    expect(
      await a.agents.rotate(
        "calm",
        { keyHash: keyHash("calm-next"), keyPrefix: "ty_live_dddd" },
        8,
      ),
    ).toBe(true);
    expect(await a.agents.revoke("calm", 9)).toBe(true);
    expect(
      (await a.agents.events("calm")).map(({ event, keyPrefix, at }) => [
        event,
        keyPrefix,
        at,
      ]),
    ).toEqual([
      ["issued", "ty_live_cccc", 1],
      ["rotated", "ty_live_dddd", 8],
      ["revoked", "ty_live_dddd", 9],
    ]);
  });
  it("rejects more memberships than the limit as invalid input", async () => {
    await expect(
      a.profiles.assign(
        "calm",
        Array.from(
          { length: LIMITS.membershipsPerAgent + 1 },
          (_, i) => `profile-${i}`,
        ),
      ),
    ).rejects.toBeInstanceOf(InvalidMembershipError);
  });
});
it("checks more agents than D1's 100 bound parameters in one read", async () => {
  // 128 listeners is the per-workspace stream cap; one parameter per id would
  // exceed D1's limit and fail the whole read.
  const ids = Array.from({ length: 150 }, (_, i) => `wide-${i}`);
  for (const id of ids)
    await a.agents.create({
      id,
      name: "Synthetic",
      keyHash: Buffer.from(id).toString("hex").padEnd(64, "0"),
      keyPrefix: "ty_test_abcd",
      createdAt: 1,
    });
  await db
    .prepare("UPDATE agents SET revoked_at = 1 WHERE id = 'wide-7'")
    .run();
  const active = await a.agents.active([...ids, "missing", "foreign-1"]);
  expect(active.size).toBe(149);
  expect(active.has("wide-7")).toBe(false);
  expect(active.has("wide-149")).toBe(true);
});

describe("migration 0003 on a populated database", () => {
  /** Applies migrations whose file name sorts in (after, through]. */
  async function migrate(database: D1Database, after: string, through: string) {
    const directory = new URL("../packages/db/migrations/", import.meta.url);
    for (const filename of (await readdir(directory))
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      if (filename <= after) continue;
      if (filename > through) break;
      for (const statement of (
        await readFile(new URL(filename, directory), "utf8")
      ).split("--> statement-breakpoint"))
        if (statement.trim()) await database.prepare(statement).run();
    }
  }
  async function populated(envelope: "blob" | "text") {
    const local = new Miniflare({
      workers: [
        {
          config: {
            name: `migration-${envelope}`,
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
            env: { DB: { type: "d1", name: `migration-${envelope}` } },
          },
        },
      ],
    });
    const database = await local.getD1Database("DB");
    await migrate(database, "", "0002_~");
    await database
      .prepare("INSERT INTO workspaces (id, name) VALUES ('w', 'Synthetic')")
      .run();
    await database
      .prepare(
        "INSERT INTO servers (workspace_id,id,slug,display_name,transport,url,auth_kind,enabled,created_at) VALUES ('w','s','s','Synthetic','http','https://example.com/mcp','bearer',1,1)",
      )
      .run();
    await database
      .prepare(
        envelope === "blob"
          ? "INSERT INTO secrets (workspace_id,server_id,field,ciphertext,iv,wrapped_dek,wrap_iv,key_version,updated_at) VALUES ('w','s','bearer',zeroblob(16),zeroblob(12),zeroblob(48),zeroblob(12),1,1)"
          : "INSERT INTO secrets (workspace_id,server_id,field,ciphertext,iv,wrapped_dek,wrap_iv,key_version,updated_at) VALUES ('w','s','bearer',zeroblob(16),'xxxxxxxxxxxx',zeroblob(48),zeroblob(12),1,1)",
      )
      .run();
    return { local, database };
  }
  it("preserves servers and envelopes through 0003 and later", async () => {
    const { local, database } = await populated("blob");
    try {
      await migrate(database, "0002_~", "9999");
      const repo = repositories(database, workspaceScope("w"));
      expect(await repo.servers.get("s")).toMatchObject({
        url: "https://example.com/mcp",
        enabled: true,
      });
      expect((await repo.secrets.get("s", "bearer"))?.wrappedDek).toEqual(
        new Uint8Array(48),
      );
    } finally {
      await local.dispose();
    }
  });
  it("fails rather than silently dropping an existing text envelope", async () => {
    const { local, database } = await populated("text");
    try {
      // The recreated secrets table's CHECK rejects the copied text IV.
      await expect(migrate(database, "0002_~", "0003_~")).rejects.toThrow(
        /CHECK constraint failed/,
      );
    } finally {
      await local.dispose();
    }
  });
});

describe("revoked agents", () => {
  const seed = (repo: ReturnType<typeof repositories>, id: string) =>
    repo.agents.create({
      id,
      name: "Synthetic",
      keyHash: Array.from(id, (char) => char.charCodeAt(0).toString(16))
        .join("")
        .padStart(64, "0")
        .slice(-64),
      keyPrefix: "ty_live_purg",
      createdAt: 1,
    });
  it("drops profile grants with the revocation, but not with a rotation", async () => {
    await seed(a, "grants");
    await a.profiles.create("purge-profile", "Purge profile");
    await a.profiles.assign("grants", ["purge-profile"]);
    expect(
      await a.agents.rotate(
        "grants",
        { keyHash: "e".repeat(64), keyPrefix: "ty_live_next" },
        2,
      ),
    ).toBe(true);
    expect(await a.profiles.memberships("grants")).toEqual(["purge-profile"]);
    expect(await a.agents.revoke("grants", 3)).toBe(true);
    expect(await a.profiles.memberships("grants")).toEqual([]);
    expect((await a.agents.events("grants")).map(({ event }) => event)).toEqual(
      ["issued", "rotated", "revoked"],
    );
    await a.profiles.remove("purge-profile");
  });
  it("purges in bounded batches, oldest first, within one workspace", async () => {
    for (const id of ["p1", "p2", "p3"]) {
      await seed(a, id);
      await a.agents.revoke(id, Number(id.slice(1)) - 10);
    }
    await seed(b, "p1");
    await b.agents.revoke("p1", -9);
    expect(await a.agents.purgeRevoked(-7, 2)).toBe(2);
    expect(await a.agents.get("p1")).toBeUndefined();
    expect(await a.agents.get("p2")).toBeUndefined();
    expect(await a.agents.get("p3")).toBeDefined();
    expect(await a.agents.purgeRevoked(-7, 2)).toBe(1);
    expect(await a.agents.purgeRevoked(-7, 2)).toBe(0);
    expect(await b.agents.get("p1")).toBeDefined();
  });
});

it("opportunistically purges only expired owner sessions in this workspace", async () => {
  const now = 1000;
  await a.ownerSessions.create(
    { idHash: "a".repeat(64), credentialId: "owner", expiresAt: now },
    now - 1,
  );
  await b.ownerSessions.create(
    { idHash: "b".repeat(64), credentialId: "owner", expiresAt: now },
    now - 1,
  );
  await a.ownerSessions.create(
    { idHash: "c".repeat(64), credentialId: "owner", expiresAt: now + 1 },
    now,
  );
  const rows = await db
    .prepare(
      "SELECT id_hash FROM owner_sessions WHERE credential_id = 'owner' ORDER BY id_hash",
    )
    .all();
  expect(rows.results).toEqual([
    { id_hash: "b".repeat(64) },
    { id_hash: "c".repeat(64) },
  ]);
});
