import { readdir, readFile } from "node:fs/promises";
import { URL } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type NewSecret,
  provisionWorkspace,
  repositories,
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

it("validates every server mutation, including enabling legacy unsafe rows", async () => {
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
    a.servers.update("updates", { displayName: "Renamed" }),
  ).rejects.toThrow("write_failed");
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
