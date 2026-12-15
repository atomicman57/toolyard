import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  credentialStatus,
  MAX_CREDENTIAL_LENGTH,
  staticCredential,
} from "../apps/gateway/src/credentials";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { registryHarness } from "./registry-harness";

describe("credential bodies", () => {
  it("accepts a bearer token and a named header", () => {
    expect(staticCredential("bearer", { value: "abc" })).toEqual({
      field: "bearer",
      value: "abc",
    });
    expect(
      staticCredential("header", { header: "X-Api-Key", value: "a b" }),
    ).toEqual({ field: "header:x-api-key", value: "a b" });
  });
  it.each([
    ["no body", "bearer", null],
    ["an array", "bearer", [{ value: "x" }]],
    ["an empty value", "bearer", { value: "" }],
    ["a non-string value", "bearer", { value: 1 }],
    ["a space in a bearer", "bearer", { value: "a b" }],
    ["a header on a bearer server", "bearer", { header: "X-Key", value: "a" }],
    ["an unknown field", "bearer", { value: "a", workspaceId: "b" }],
    ["a newline", "header", { header: "X-Key", value: "a\r\nHost: evil" }],
    ["a non-ASCII value", "header", { header: "X-Key", value: "é" }],
    ["edge whitespace", "header", { header: "X-Key", value: " a" }],
    ["no header name", "header", { value: "a" }],
    ["an invalid name", "header", { header: "X Key", value: "a" }],
    ["a framing header", "header", { header: "Content-Length", value: "1" }],
    ["a transport header", "header", { header: "Mcp-Session-Id", value: "a" }],
    ["a proxy header", "header", { header: "X-Forwarded-For", value: "a" }],
    ["the Host header", "header", { header: "HOST", value: "evil.example" }],
    ["a server without credentials", "none", { value: "a" }],
    ["an OAuth server", "oauth", { value: "a" }],
  ] as const)("rejects %s", (_name, kind, body) => {
    expect(staticCredential(kind, body)).toBeUndefined();
  });
  it("bounds the value", () => {
    const value = "a".repeat(MAX_CREDENTIAL_LENGTH);
    expect(staticCredential("bearer", { value })).toBeDefined();
    expect(staticCredential("bearer", { value: `${value}a` })).toBeUndefined();
  });
  it("reports status without contents", () => {
    const status = (
      authKind: "none" | "bearer" | "header",
      field?: string,
      expiresAt: number | null = null,
    ) =>
      credentialStatus({ authKind }, field ? [{ field, expiresAt }] : [], 10);
    expect(status("none")).toBe("not_required");
    expect(status("bearer")).toBe("missing");
    expect(status("bearer", "header:x-key")).toBe("missing");
    expect(status("bearer", "bearer", 10)).toBe("expired");
    expect(status("bearer", "bearer", 11)).toBe("set");
    expect(status("header", "header:x-key")).toBe("set");
  });
});

describe("credential routes", () => {
  let sandbox: Awaited<ReturnType<typeof registryHarness>>;
  const servers = async () =>
    (await (
      await sandbox.admin("/servers", undefined, "GET")
    ).json()) as Array<{ id: string; credential: string }>;
  const statusOf = async (id: string) =>
    (await servers()).find((server) => server.id === id)?.credential;
  const register = (id: string, authKind: string, path: string) =>
    sandbox.admin("/servers", {
      id,
      slug: id,
      displayName: id,
      transport: "http",
      url: `https://fake.example${path}`,
      authKind,
      enabled: true,
    });
  const sync = async (id: string) =>
    (await sandbox.admin(`/servers/${id}/sync`)).status;
  beforeAll(async () => {
    sandbox = await registryHarness();
  }, 30_000);
  afterAll(() => sandbox?.dispose());

  it("stores, replaces and removes a bearer that only the vault can read", async () => {
    expect((await register("typed", "bearer", "/mcp")).status).toBe(201);
    expect(await statusOf("typed")).toBe("missing");
    expect(await sync("typed")).toBe(503);
    const put = (value: string) =>
      sandbox.admin("/servers/typed/credential", { value }, "PUT");
    const wrong = await put("wrong-credential");
    expect(wrong.status).toBe(200);
    expect(await wrong.json()).toEqual({ stored: true });
    expect(await sync("typed")).toBe(503);
    expect((await put("fake-downstream-credential")).status).toBe(200);
    expect(await sync("typed")).toBe(200);
    expect(await statusOf("typed")).toBe("set");
    const listing = JSON.stringify(await servers());
    expect(listing).not.toContain("fake-downstream-credential");
    expect(listing).not.toContain("ciphertext");
    const stored = await repositories(
      sandbox.db,
      workspaceScope("workspace-a"),
    ).secrets.get("typed", "bearer");
    expect(new TextDecoder().decode(stored?.ciphertext)).not.toContain("fake");
    expect(
      (await sandbox.admin("/servers/typed/credential", undefined, "DELETE"))
        .status,
    ).toBe(204);
    expect(await statusOf("typed")).toBe("missing");
    expect(await sync("typed")).toBe(503);
  });
  it("sends a custom header, and nothing left from an earlier header name", async () => {
    expect((await register("keyed", "header", "/header/mcp")).status).toBe(201);
    const put = (header: string) =>
      sandbox.admin(
        "/servers/keyed/credential",
        { header, value: "fake-header-credential" },
        "PUT",
      );
    expect((await put("X-Other-Key")).status).toBe(200);
    expect(await sync("keyed")).toBe(503);
    expect((await put("X-Api-Key")).status).toBe(200);
    expect(await sync("keyed")).toBe(200);
    const { secrets } = await repositories(
      sandbox.db,
      workspaceScope("workspace-a"),
    ).secrets.snapshot("keyed");
    expect(secrets.map((secret) => secret.field)).toEqual(["header:x-api-key"]);
  });
  it("sends no credential to a server that needs none, and stores none", async () => {
    expect((await register("open", "none", "/open/mcp")).status).toBe(201);
    expect(await statusOf("open")).toBe("not_required");
    expect(await sync("open")).toBe(200);
    expect(
      (await sandbox.admin("/servers/open/credential", { value: "x" }, "PUT"))
        .status,
    ).toBe(400);
  });
  it("needs the admin session and an existing server", async () => {
    const init = { method: "PUT", body: JSON.stringify({ value: "x" }) };
    expect(
      (await sandbox.request("/admin/servers/fake/credential", init)).status,
    ).toBe(401);
    expect(
      (await sandbox.admin("/servers/none-such/credential", {}, "PUT")).status,
    ).toBe(404);
  });
  it("doesn't delete a server through an unknown subresource", async () => {
    expect(
      (await sandbox.admin("/servers/open/other", undefined, "DELETE")).status,
    ).toBe(404);
    expect(await statusOf("open")).toBe("not_required");
  });
  it("drops the credential when the endpoint moves to another origin", async () => {
    const moved = await sandbox.admin(
      "/servers/keyed",
      { url: "https://other.example/header/mcp" },
      "PATCH",
    );
    expect(await moved.json()).toEqual({
      updated: true,
      credentialCleared: true,
    });
    expect(await statusOf("keyed")).toBe("missing");
  });
  it("keeps every credential out of worker logs", () => {
    const logs = sandbox.logs.join("\n");
    for (const secret of [
      "fake-downstream-credential",
      "fake-header-credential",
      "wrong-credential",
    ])
      expect(logs).not.toContain(secret);
  });
});
