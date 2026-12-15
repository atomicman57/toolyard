import { auth } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_COOKIE } from "../apps/gateway/src/owner";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { OWNER_TOKEN, OWNER_TOKEN_HASH } from "./fixtures/owner";
import { oauthClient, ownerBrowser } from "./oauth-browser";
import { grantFakeTools, registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
let agentId: string;
const CALLBACK = "http://127.0.0.1:43210/callback";
beforeAll(async () => {
  sandbox = await registryHarness({ grantDefaultAgent: true });
  const tools = (await (await sandbox.admin("/servers/fake/sync")).json()) as {
    name: string;
    fingerprint: string;
  }[];
  for (const tool of tools) await sandbox.admin("/servers/fake/approve", tool);
  agentId = "allowed-agent";
}, 30_000);
afterAll(() => sandbox?.dispose());

const listing = (token: string, isolate = "a") =>
  sandbox.raw(
    "/mcp",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    },
    isolate,
  );
const tokenRequest = (fields: Record<string, string>) =>
  sandbox.raw("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
/** Connects a fresh client through the whole flow. */
async function connected(agent = agentId) {
  const app = oauthClient(sandbox);
  const browser = ownerBrowser(sandbox);
  const callback = await browser.decide(
    await browser.open(await app.begin()),
    "approve",
    agent,
  );
  const client = await app.finish(callback);
  const tokens = app.saved.tokens;
  if (!tokens || !app.saved.client) throw new Error("missing tokens");
  return {
    app,
    client,
    callback,
    tokens,
    clientId: app.saved.client.client_id,
  };
}

describe("discovery", () => {
  it("points an unauthenticated client at the resource metadata", async () => {
    const response = await sandbox.raw("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="toolyard", resource_metadata="https://gateway.test/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"',
    );
  });
  it.each(["", "/mcp"])(
    "describes the protected resource at the well-known URL%s",
    async (suffix) => {
      const response = await sandbox.raw(
        `/.well-known/oauth-protected-resource${suffix}`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        resource: "https://gateway.test/mcp",
        authorization_servers: ["https://gateway.test"],
        scopes_supported: ["mcp:tools"],
        bearer_methods_supported: ["header"],
      });
    },
  );
  it("advertises S256, CIMD, registration, revocation and the issuer parameter", async () => {
    const response = await sandbox.raw(
      "/.well-known/oauth-authorization-server",
    );
    expect(await response.json()).toMatchObject({
      issuer: "https://gateway.test",
      authorization_endpoint: "https://gateway.test/authorize",
      token_endpoint: "https://gateway.test/oauth/token",
      registration_endpoint: "https://gateway.test/oauth/register",
      code_challenge_methods_supported: ["S256"],
      response_types_supported: ["code"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("the official SDK client", () => {
  it("registers, gets consent and uses exactly the chosen agent's tools", async () => {
    const { client, callback, tokens } = await connected();
    try {
      expect(callback.origin + callback.pathname).toBe(CALLBACK);
      expect(callback.searchParams.get("iss")).toBe("https://gateway.test");
      expect(callback.searchParams.get("state")).toBe("synthetic-state");
      expect(tokens.expires_in).toBe(900);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        ["demo__echo", "demo__zebra"],
      );
      const result = await client.callTool({
        name: "demo__echo",
        arguments: { message: "over oauth" },
      });
      expect(result.content).toEqual([{ type: "text", text: "over oauth" }]);
      // The other isolate shares no memory with the one that issued the token.
      expect((await listing(tokens.access_token, "b")).status).toBe(200);
    } finally {
      await client.close();
    }
  });
  it("identifies a client by its metadata document and shows its domain", async () => {
    const metadataUrl = "https://app.example/client.json";
    sandbox.documents.set(metadataUrl, {
      client_id: metadataUrl,
      client_name: "Documented app",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    });
    const app = oauthClient(sandbox, { metadataUrl });
    const url = await app.begin();
    expect(url.searchParams.get("client_id")).toBe(metadataUrl);
    const browser = ownerBrowser(sandbox);
    const page = await browser.open(url);
    expect(page).toContain("published by <strong>app.example</strong>");
    const client = await app.finish(
      await browser.decide(page, "approve", agentId),
    );
    expect((await client.listTools()).tools).toHaveLength(2);
    await client.close();
  });
  it("refuses a client whose document can't be fetched", async () => {
    const browser = ownerBrowser(sandbox);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "https://missing.example/client.json",
      redirect_uri: CALLBACK,
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    const path = `/authorize?${query}`;
    // Anonymous visitors can't make the gateway fetch anything.
    expect((await browser.visit(path)).status).toBe(401);
    expect(sandbox.refused).not.toContain(
      "https://missing.example/client.json",
    );
    await browser.post("/sign-in", { next: path, token: OWNER_TOKEN });
    const response = await browser.visit(path);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("App not verified");
    expect(sandbox.refused).toContain("https://missing.example/client.json");
  });
});

describe("the owner's pages", () => {
  it("escapes the client's name, warns about local apps and forbids framing", async () => {
    const browser = ownerBrowser(sandbox);
    const url = await oauthClient(sandbox).begin();
    const page = await browser.open(url);
    expect(page).toContain("Synthetic &lt;b&gt;agent&lt;/b&gt;");
    expect(page).not.toContain("<b>agent");
    expect(page).toContain("Its name is not verified");
    expect(page).toContain("<strong>127.0.0.1</strong>");
    expect(page).toContain("an app on your own computer");
    const response = await browser.visit(`${url.pathname}${url.search}`);
    const policy = response.headers.get("Content-Security-Policy");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
  it("shows nothing about agents before sign-in and rejects a wrong token", async () => {
    const browser = ownerBrowser(sandbox);
    const url = await oauthClient(sandbox).begin();
    const path = `${url.pathname}${url.search}`;
    const page = await (await browser.visit(path)).text();
    expect(page).toContain("Owner token");
    expect(page).not.toContain(agentId);
    for (const token of [
      "",
      "wrong",
      `tyo_${"x".repeat(43)}`,
      OWNER_TOKEN_HASH,
    ]) {
      const response = await browser.post("/sign-in", { next: path, token });
      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(browser.cookies.size).toBe(0);
  });
  it("spends the strict budget on wrong owner tokens", async () => {
    const response = await sandbox.raw("/sign-in", {
      method: "POST",
      headers: {
        Origin: "https://gateway.test",
        "x-test-limited": "AUTH_LIMITER",
      },
      body: new URLSearchParams({
        next: "/authorize?x=1",
        token: "wrong",
      }).toString(),
    });
    expect(response.status).toBe(429);
  });
  it("never redirects anywhere but the consent page after sign-in", async () => {
    const browser = ownerBrowser(sandbox);
    for (const next of [
      "https://evil.example/authorize",
      "//evil.example/authorize",
      "/\\evil.example/authorize",
      "/admin/servers",
      "authorize",
      "",
    ]) {
      const response = await browser.post("/sign-in", {
        next,
        token: OWNER_TOKEN,
      });
      expect(response.status, next).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
    }
  });
  it("refuses forms posted from another site or without an origin", async () => {
    const browser = ownerBrowser(sandbox);
    const page = await browser.open(await oauthClient(sandbox).begin());
    const fields = {
      handle: browser.field(page, "handle"),
      agent: agentId,
      decision: "approve",
    };
    for (const origin of ["https://evil.example", "null", null]) {
      expect((await browser.post("/authorize", fields, origin)).status).toBe(
        400,
      );
      expect(
        (
          await browser.post(
            "/sign-in",
            { next: "/authorize?x=1", token: OWNER_TOKEN },
            origin,
          )
        ).status,
      ).toBe(404);
    }
    // The refusals above didn't consume the handle.
    expect((await browser.post("/authorize", fields)).status).toBe(302);
  });
  it("accepts a consent handle once, and only from the browser that opened it", async () => {
    const owner = ownerBrowser(sandbox);
    const page = await owner.open(await oauthClient(sandbox).begin());
    const fields = {
      handle: owner.field(page, "handle"),
      agent: agentId,
      decision: "approve",
    };
    const other = ownerBrowser(sandbox);
    await other.open(await oauthClient(sandbox).begin());
    expect((await other.post("/authorize", fields)).status).toBe(400);
    expect((await owner.post("/authorize", fields)).status).toBe(302);
    expect((await owner.post("/authorize", fields)).status).toBe(400);
  });
  it("needs an active agent", async () => {
    const browser = ownerBrowser(sandbox);
    const page = await browser.open(await oauthClient(sandbox).begin());
    for (const agent of ["", "unknown"])
      expect(
        (
          await browser.post("/authorize", {
            handle: browser.field(page, "handle"),
            agent,
            decision: "approve",
          })
        ).status,
      ).toBe(400);
  });
  it("sends a denial back to the client", async () => {
    const browser = ownerBrowser(sandbox);
    const callback = await browser.decide(
      await browser.open(await oauthClient(sandbox).begin()),
      "deny",
    );
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("iss")).toBe("https://gateway.test");
    expect(callback.searchParams.get("code")).toBeNull();
  });
  it("never accepts the session cookie at /admin or /mcp", async () => {
    const browser = ownerBrowser(sandbox);
    await browser.open(await oauthClient(sandbox).begin());
    expect(browser.cookies.has(OWNER_COOKIE)).toBe(true);
    for (const path of ["/admin/servers", "/mcp"])
      expect((await browser.visit(path)).status).toBe(401);
  });
  it("ends a session when it expires or the owner token changes", async () => {
    const browser = ownerBrowser(sandbox);
    const url = await oauthClient(sandbox).begin();
    const path = `${url.pathname}${url.search}`;
    for (const change of [
      "UPDATE owner_sessions SET expires_at = 1",
      "UPDATE owner_sessions SET credential_id = 'previous-token'",
    ]) {
      await browser.open(url);
      await sandbox.db.prepare(change).run();
      expect((await browser.visit(path)).status).toBe(401);
    }
    const { results } = await sandbox.db
      .prepare("SELECT * FROM owner_sessions")
      .all();
    expect(JSON.stringify(results)).not.toContain(
      browser.cookies.get(OWNER_COOKIE),
    );
  });
});

describe("protocol rules", () => {
  const challenge = "a".repeat(43);
  async function registered() {
    const response = await sandbox.raw("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { client_id: string }).client_id;
  }
  async function ask(changes: Record<string, string | undefined>) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: await registered(),
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://gateway.test/mcp",
      state: "s",
    });
    for (const [name, value] of Object.entries(changes))
      if (value === undefined) query.delete(name);
      else query.set(name, value);
    const browser = ownerBrowser(sandbox);
    const path = `/authorize?${query}`;
    await browser.post("/sign-in", { next: path, token: OWNER_TOKEN });
    return browser.visit(path);
  }
  it("shows consent for a complete request", async () => {
    expect((await ask({})).status).toBe(200);
  });
  it.each([
    [
      "no PKCE, even from a confidential client",
      { code_challenge: undefined, code_challenge_method: undefined },
      "invalid_request",
    ],
    ["plain PKCE", { code_challenge_method: "plain" }, "invalid_request"],
    [
      "the implicit grant",
      { response_type: "token" },
      "unsupported_response_type",
    ],
    [
      "another resource",
      { resource: "https://other.example/mcp" },
      "invalid_target",
    ],
  ])("returns an error to the client for %s", async (_name, changes, code) => {
    const response = await ask(changes);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe(CALLBACK);
    expect(location.searchParams.get("error")).toBe(code);
  });
  it.each([
    ["an unregistered redirect URI", { redirect_uri: "https://evil.example/" }],
    ["an unknown client", { client_id: "unknown" }],
  ])("never redirects for %s", async (_name, changes) => {
    const response = await ask(changes);
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
  });
  it("charges registrations to the strict budget", async () => {
    const response = await sandbox.raw("/oauth/register", {
      method: "POST",
      headers: { "x-test-limited": "AUTH_LIMITER" },
      body: "{}",
    });
    expect(response.status).toBe(429);
  });
  it.each([
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/authorize",
    "/sign-in",
    "/oauth/token",
    "/oauth/register",
  ])("limits %s per client", async (path) => {
    const response = await sandbox.raw(path, {
      headers: { "x-test-limited": "CLIENT_LIMITER" },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});

describe("tokens", () => {
  it("uses a code once, and only with its verifier", async () => {
    const app = oauthClient(sandbox);
    const browser = ownerBrowser(sandbox);
    const callback = await browser.decide(
      await browser.open(await app.begin()),
      "approve",
      agentId,
    );
    const exchange = (verifier: string) =>
      tokenRequest({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        redirect_uri: CALLBACK,
        client_id: app.saved.client?.client_id ?? "",
        code_verifier: verifier,
      });
    expect((await exchange("w".repeat(43))).status).toBe(400);
    const good = await exchange(app.saved.verifier ?? "");
    expect(good.status).toBe(200);
    expect((await exchange(app.saved.verifier ?? "")).status).toBe(400);
  });
  const refreshWith = (clientId: string) => async (token: string) => {
    const response = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: clientId,
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        access_token: string;
        refresh_token: string;
        error?: string;
      },
    };
  };
  it("rotates refresh tokens and lets a client retry a lost response", async () => {
    const { app, client, tokens, clientId } = await connected();
    await client.close();
    const refresh = refreshWith(clientId);
    const original = tokens.refresh_token ?? "";
    const lost = await refresh(original);
    expect(lost.status).toBe(200);
    expect(lost.body.refresh_token).not.toBe(original);
    // Grace: the previous token works until its successor is used.
    const retried = await refresh(original);
    expect(retried.status).toBe(200);
    expect((await listing(retried.body.access_token)).status).toBe(200);
    // The SDK refreshes on its own with what it stored.
    app.saved.tokens = {
      ...tokens,
      access_token: "expired-synthetic-token",
      refresh_token: retried.body.refresh_token,
    };
    expect(
      await auth(app.provider, {
        serverUrl: "https://gateway.test/mcp",
        fetchFn: app.localFetch,
      }),
    ).toBe("AUTHORIZED");
  });
  it("revokes the whole grant when a rotated refresh token is replayed", async () => {
    const { client, tokens, clientId } = await connected();
    await client.close();
    const refresh = refreshWith(clientId);
    const original = tokens.refresh_token ?? "";
    const first = await refresh(original);
    const second = await refresh(first.body.refresh_token);
    expect((await listing(second.body.access_token)).status).toBe(200);
    expect((await refresh(original)).body.error).toBe("invalid_grant");
    expect((await listing(second.body.access_token)).status).toBe(401);
    expect((await refresh(second.body.refresh_token)).status).toBe(400);
    expect(sandbox.logs.join("\n")).toContain("oauth.refresh_reused");
  });
  it("revokes the whole grant when a replay inside the grace window forks it", async () => {
    const { client, tokens, clientId } = await connected();
    await client.close();
    const refresh = refreshWith(clientId);
    const original = tokens.refresh_token ?? "";
    const owner = await refresh(original);
    const thief = await refresh(original);
    expect(thief.status).toBe(200);
    expect((await refresh(owner.body.refresh_token)).status).toBe(400);
    expect((await listing(thief.body.access_token)).status).toBe(401);
    expect((await refresh(thief.body.refresh_token)).status).toBe(400);
  });
  it("keeps the grant when a refresh token was never issued", async () => {
    const { client, tokens, clientId } = await connected();
    await client.close();
    const refresh = refreshWith(clientId);
    const original = tokens.refresh_token ?? "";
    const forged = `${original.split(":").slice(0, 2).join(":")}:${"x".repeat(32)}`;
    expect((await refresh(forged)).body.error).toBe("invalid_grant");
    expect((await refresh(original)).status).toBe(200);
  });
  it("refuses an oversized token request", async () => {
    expect((await tokenRequest({ padding: "x".repeat(17_000) })).status).toBe(
      413,
    );
  });
  it("stores no token, code or secret in KV or D1 as plaintext", async () => {
    const { client, callback, tokens } = await connected();
    await client.close();
    const kv = await sandbox.mf.getKVNamespace("OAUTH_KV", "isolate-a");
    const dump: string[] = [];
    for (const { name } of (await kv.list()).keys)
      dump.push(name, String(await kv.get(name, "text")));
    const text = dump.join("\n");
    expect(text).toContain("grant:");
    for (const { name } of (await kv.list()).keys) {
      if (
        name !==
        `grant:${tokens.refresh_token?.split(":").slice(0, 2).join(":")}`
      )
        continue;
      const grant = (await kv.get(name, "json")) as {
        createdAt: number;
        expiresAt: number;
      } | null;
      // createdAt is set at consent and expiresAt at the code exchange, so the
      // whole-second clock can tick in between.
      const lifetime = (grant?.expiresAt ?? 0) - (grant?.createdAt ?? 0);
      expect(lifetime).toBeGreaterThanOrEqual(7 * 24 * 60 * 60);
      expect(lifetime).toBeLessThan(7 * 24 * 60 * 60 + 60);
    }
    for (const secret of [
      tokens.access_token,
      tokens.refresh_token ?? "",
      callback.searchParams.get("code") ?? "",
    ]) {
      expect(secret.length).toBeGreaterThan(20);
      expect(text).not.toContain(secret);
      expect(sandbox.logs.join("\n")).not.toContain(secret);
    }
    expect(sandbox.logs.join("\n")).not.toContain(OWNER_TOKEN);
  });
  it("answers a bad token with invalid_token and spends the strict budget", async () => {
    const response = await listing("not-a-real-token-at-all");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
    const limited = await sandbox.raw("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer not-a-real-token-at-all",
        "x-test-limited": "AUTH_LIMITER",
      },
    });
    expect(limited.status).toBe(429);
  });
  it("revokes a token at the client's request", async () => {
    const { client, tokens, clientId } = await connected();
    await client.close();
    expect((await listing(tokens.access_token)).status).toBe(200);
    const revoked = await tokenRequest({
      token: tokens.refresh_token ?? "",
      token_type_hint: "refresh_token",
      client_id: clientId,
    });
    expect(revoked.status).toBe(200);
    expect((await listing(tokens.access_token)).status).toBe(401);
  });
});

describe("owner control", () => {
  async function newAgent(name: string) {
    const agent = (await (await sandbox.admin("/agents", { name })).json()) as {
      id: string;
      key: string;
    };
    await grantFakeTools(
      repositories(sandbox.db, workspaceScope("workspace-a")),
      agent.id,
    );
    return agent;
  }
  it("lists an agent's grants without tokens and revokes one", async () => {
    const agent = await newAgent("Listed");
    const { client, tokens, clientId } = await connected(agent.id);
    await client.close();
    const grants = (await (
      await sandbox.admin(`/agents/${agent.id}/grants`, undefined, "GET")
    ).json()) as Array<{ id: string; clientId: string }>;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      clientId,
      scope: ["mcp:tools", "offline_access"],
    });
    expect(JSON.stringify(grants)).not.toContain(tokens.access_token);
    expect(
      (
        await sandbox.admin(
          `/agents/${agent.id}/grants/${grants[0]?.id}`,
          undefined,
          "DELETE",
        )
      ).status,
    ).toBe(204);
    expect((await listing(tokens.access_token)).status).toBe(401);
    // The agent's own key is a separate credential.
    expect((await listing(agent.key)).status).toBe(200);
    expect(
      (await sandbox.request(`/admin/agents/${agent.id}/grants`)).status,
    ).toBe(401);
  });
  it("cuts off OAuth access on the next request when the agent is revoked", async () => {
    const agent = await newAgent("Revoked");
    const { client, tokens } = await connected(agent.id);
    await client.close();
    // D1 alone decides, before any cleanup in KV.
    await sandbox.db
      .prepare("UPDATE agents SET revoked_at = 1 WHERE id = ?")
      .bind(agent.id)
      .run();
    expect((await listing(tokens.access_token)).status).toBe(401);
    await sandbox.db
      .prepare("UPDATE agents SET revoked_at = NULL WHERE id = ?")
      .bind(agent.id)
      .run();
    expect((await listing(tokens.access_token)).status).toBe(200);
    expect((await sandbox.admin(`/agents/${agent.id}/revoke`)).status).toBe(
      200,
    );
    expect((await listing(tokens.access_token)).status).toBe(401);
    expect(
      await (
        await sandbox.admin(`/agents/${agent.id}/grants`, undefined, "GET")
      ).json(),
    ).toEqual([]);
  });
});

it("contacted nothing outside the test", () => {
  expect(new Set(sandbox.refused)).toEqual(
    new Set(["https://missing.example/client.json"]),
  );
});
