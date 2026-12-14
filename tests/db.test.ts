import { readdir, readFile } from "node:fs/promises";
import { URL } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type NewSecret,
  provisionWorkspace,
  repositories,
  workspaceScope,
} from "../packages/db/src/index";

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
  wrappedDek: new TextEncoder().encode("fake-wrapped-dek"),
  wrapIv: new Uint8Array(12).fill(2),
  keyVersion: 1,
});
beforeAll(async () => {
  db = await mf.getD1Database("DB");
  const directory = new URL("../packages/db/migrations/", import.meta.url);
  for (const file of (await readdir(directory))
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    const migration = await readFile(new URL(file, directory), "utf8");
    for (const statement of migration.split("--> statement-breakpoint"))
      if (statement.trim()) await db.prepare(statement).run();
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
      wrappedDek: new TextEncoder().encode("fake-new-wrap"),
      wrapIv: new Uint8Array(12).fill(3),
      keyVersion: 2,
    };
    expect(await a.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    expect(await b.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      true,
    );
    const rotated = await b.secrets.get("b-only", "bearer");
    expect(rotated?.ciphertext).toEqual(previous.ciphertext);
    expect(rotated?.iv).toEqual(previous.iv);
    expect(rotated?.keyVersion).toBe(2);
    expect(rotated?.updatedAt).toBe(1);
    expect(await b.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    // Credential refresh changes wrappedDek even if its timestamp/version is unchanged.
    await b.secrets.put(
      {
        ...secret("b-only"),
        wrappedDek: new TextEncoder().encode("fake-refreshed-wrap"),
      },
      1,
    );
    expect(await b.secrets.rewrap("b-only", "bearer", previous, next)).toBe(
      false,
    );
    expect((await b.secrets.get("b-only", "bearer"))?.wrappedDek).toEqual(
      new TextEncoder().encode("fake-refreshed-wrap"),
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
  it("sanitizes database errors and rejects empty or malformed scopes", async () => {
    for (const value of ["", "../other", "a b"])
      expect(() => workspaceScope(value)).toThrow("invalid_scope");
    await expect(
      provisionWorkspace(db, "workspace-a", "Fake duplicate"),
    ).rejects.toMatchObject({ code: "write_failed" });
  });
});
