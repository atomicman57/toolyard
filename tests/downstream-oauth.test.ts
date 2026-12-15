import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectRequest } from "../apps/gateway/src/downstream-oauth";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { OWNER_TOKEN } from "./fixtures/owner";
import { ownerBrowser } from "./oauth-browser";
import { grantFakeTools, registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
let repo: ReturnType<typeof repositories>;
const AS = "https://as.example";
/** Every token the fake servers issue or are sent carries one of these. */
const SECRETS = [
  "synthetic-access-",
  "synthetic-refresh-",
  "synthetic-code-",
  "fake-client-secret",
];
beforeAll(async () => {
  sandbox = await registryHarness({ grantDefaultAgent: true });
  repo = repositories(sandbox.db, workspaceScope("workspace-a"));
  expect((await register("remote")).status).toBe(201);
}, 30_000);
afterAll(() => sandbox?.dispose());
beforeEach(async () => {
  await settings({});
});

const register = (id: string, url = "https://oauth.example/mcp") =>
  sandbox.admin("/servers", {
    id,
    slug: id,
    displayName: id,
    transport: "http",
    url,
    authKind: "oauth",
    enabled: true,
  });
async function upstream(url: string, init?: RequestInit) {
  const worker = await sandbox.mf.getWorker("fake");
  return worker.fetch(url, {
    redirect: "manual",
    ...(init?.method ? { method: init.method } : {}),
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
  });
}
const settings = (body: object, server = AS) =>
  upstream(`${server}/__settings`, {
    method: "POST",
    body: JSON.stringify(body),
  });
const tokenRequests = async (server = AS) =>
  (await (await upstream(`${server}/__requests`)).json()) as Record<
    string,
    number
  >;
const credential = async (id = "remote") =>
  (
    (await (
      await sandbox.admin("/servers", undefined, "GET")
    ).json()) as Array<{ id: string; credential: string }>
  ).find((server) => server.id === id)?.credential;
async function begin(body: object = {}, id = "remote"): Promise<URL> {
  const response = await sandbox.admin(`/servers/${id}/oauth/connect`, body);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return new URL(JSON.parse(text).authorizationUrl);
}
/** The authorization server approves and sends the browser back. */
async function approve(authorizationUrl: URL): Promise<URL> {
  const response = await upstream(authorizationUrl.href);
  expect(response.status).toBe(302);
  return new URL(response.headers.get("Location") ?? "");
}
async function signedIn() {
  const browser = ownerBrowser(sandbox);
  const response = await browser.post("/sign-in", {
    next: "/authorize?x=1",
    token: OWNER_TOKEN,
  });
  expect(response.status).toBe(303);
  return browser;
}
async function land(callback: URL) {
  const browser = await signedIn();
  const response = await browser.visit(
    `${callback.pathname}${callback.search}`,
  );
  return { status: response.status, page: await response.text() };
}
async function connect(body: object = {}) {
  const landed = await land(await approve(await begin(body)));
  expect(landed.status, landed.page).toBe(200);
}
const sync = () => sandbox.admin("/servers/remote/sync");
const expire = () =>
  sandbox.db
    .prepare("UPDATE secrets SET expires_at = 1 WHERE field = 'oauth_access'")
    .run();

describe("connect requests", () => {
  it("accepts nothing, a scope, or a client the owner registered", () => {
    expect(connectRequest({})).toEqual({});
    expect(connectRequest({ scope: "a b" })).toEqual({ scope: "a b" });
    expect(connectRequest({ clientId: "a", clientSecret: "b" })).toEqual({
      client: { id: "a", secret: "b" },
    });
  });
  it.each([
    null,
    [],
    { clientSecret: "orphan" },
    { clientId: "" },
    { clientId: "a\nb" },
    { scope: 1 },
    { workspaceId: "other" },
  ])("rejects %j", (body) => expect(connectRequest(body)).toBeUndefined());
});

describe("connecting", () => {
  it("identifies itself with its metadata document and uses the tokens", async () => {
    expect(await credential()).toBe("missing");
    const url = await begin();
    expect(url.origin).toBe(AS);
    const query = Object.fromEntries(url.searchParams);
    expect(query).toMatchObject({
      client_id: "https://gateway.test/oauth/client.json",
      redirect_uri: "https://gateway.test/oauth/callback",
      code_challenge_method: "S256",
      resource: "https://oauth.example/mcp",
      scope: "tools",
    });
    const document = await sandbox.raw("/oauth/client.json");
    expect(await document.json()).toMatchObject({
      client_id: query["client_id"],
      redirect_uris: [query["redirect_uri"]],
      token_endpoint_auth_method: "none",
    });
    const landed = await land(await approve(url));
    expect(landed).toMatchObject({ status: 200 });
    expect(landed.page).toContain("Server connected");
    expect(await credential()).toBe("set");
    expect(await repo.oauth.get("remote")).toMatchObject({
      issuer: AS,
      registration: "metadata",
      tokenAuthMethod: "none",
      resource: "https://oauth.example/mcp",
    });
    expect((await sync()).status).toBe(200);
  });
  it("falls back to dynamic registration", async () => {
    await settings({ metadataDocuments: false });
    await connect();
    expect(await repo.oauth.get("remote")).toMatchObject({
      registration: "dynamic",
      clientId: expect.stringMatching(/^registered-/),
    });
    expect((await sync()).status).toBe(200);
  });
  it("prefers a client the owner registered and authenticates with its secret", async () => {
    await connect({
      clientId: "static-client",
      clientSecret: "fake-client-secret",
    });
    expect(await repo.oauth.get("remote")).toMatchObject({
      registration: "static",
      clientId: "static-client",
      tokenAuthMethod: "client_secret_basic",
    });
    await expire();
    expect((await sync()).status).toBe(200);
    expect((await tokenRequests())["refresh_token"]).toBe(1);
  });
  it.each([
    [
      "no way to register",
      { metadataDocuments: false, registration: false },
      "registration_unavailable",
    ],
    ["no PKCE", { pkce: false }, "unsupported_authorization_server"],
  ])("refuses a server with %s", async (_name, changes, error) => {
    await settings(changes);
    const response = await sandbox.admin("/servers/remote/oauth/connect", {});
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error });
  });
  it("refuses a server without OAuth metadata", async () => {
    expect((await register("plain", "https://fake.example/mcp")).status).toBe(
      201,
    );
    const response = await sandbox.admin("/servers/plain/oauth/connect", {});
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "discovery_failed" });
    await sandbox.admin("/servers/plain", undefined, "DELETE");
  });
  it("doesn't accept a pasted token, or start for other auth kinds", async () => {
    expect(
      (await sandbox.admin("/servers/remote/credential", { value: "x" }, "PUT"))
        .status,
    ).toBe(400);
    expect(
      (await sandbox.admin("/servers/fake/oauth/connect", {})).status,
    ).toBe(404);
    expect(
      (await sandbox.request("/admin/servers/remote/oauth/connect")).status,
    ).toBe(401);
  });
});

describe("the callback", () => {
  it("needs the owner's session and resumes after sign-in", async () => {
    const callback = await approve(await begin());
    const path = `${callback.pathname}${callback.search}`;
    const browser = ownerBrowser(sandbox);
    const anonymous = await browser.visit(path);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Referrer-Policy")).toBe("no-referrer");
    const next = browser.field(await anonymous.text(), "next");
    expect(next).toBe(path);
    expect(await tokenRequests()).toEqual({});
    await browser.post("/sign-in", { next, token: OWNER_TOKEN });
    expect((await browser.visit(path)).status).toBe(200);
  });
  it("works once", async () => {
    const callback = await approve(await begin());
    expect((await land(callback)).status).toBe(200);
    const again = await land(callback);
    expect(again.status).toBe(409);
    expect(again.page).toContain("already used");
    expect(await credential()).toBe("set");
  });
  it("rejects an unknown state, and one replaced by a newer attempt", async () => {
    const forged = new URL(
      "https://gateway.test/oauth/callback?state=x&code=y",
    );
    expect((await land(forged)).status).toBe(409);
    const older = await approve(await begin());
    const newer = await approve(await begin());
    expect((await land(older)).status).toBe(409);
    expect((await land(newer)).status).toBe(200);
    expect((await sandbox.raw("/oauth/callback")).status).toBe(401);
  });
  it("reports a denial without repeating what the server said", async () => {
    const url = await begin();
    const landed = await land(
      new URL(
        `https://gateway.test/oauth/callback?error=access_denied&error_description=%3Cb%3Einjected&state=${url.searchParams.get("state")}`,
      ),
    );
    expect(landed.status).toBe(409);
    expect(landed.page).toContain("did not grant access");
    expect(landed.page).not.toContain("injected");
  });
  it("stores nothing if the server moved during sign-in", async () => {
    await sandbox.admin("/servers/remote/credential", undefined, "DELETE");
    const callback = await approve(await begin());
    await sandbox.admin(
      "/servers/remote",
      { url: "https://moved.example/mcp" },
      "PATCH",
    );
    const landed = await land(callback);
    expect(landed.page).toContain("address changed");
    expect(await credential()).toBe("missing");
    await sandbox.admin(
      "/servers/remote",
      { url: "https://oauth.example/mcp" },
      "PATCH",
    );
  });
});

describe("authorization server mix-up", () => {
  it.each([
    ["names the other server", "https://other-as.example"],
    ["omits the issuer it promises", null],
    ["differs by a trailing slash", `${AS}/`],
  ])("sends the code nowhere when the response %s", async (_name, iss) => {
    await sandbox.admin("/servers/remote/credential", undefined, "DELETE");
    await settings({ iss });
    const landed = await land(await approve(await begin()));
    expect(landed.status).toBe(409);
    expect(landed.page).toContain("different authorization server");
    expect(await tokenRequests()).toEqual({});
    expect(await tokenRequests("https://other-as.example")).toEqual({});
    expect(await credential()).toBe("missing");
  });
});

describe("refreshing", () => {
  const refreshes = async () => (await tokenRequests())["refresh_token"] ?? 0;
  const call = async (isolate: string) => {
    const response = await sandbox.request(
      "/mcp",
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "remote__echo", arguments: { message: "hi" } },
        }),
      },
      isolate,
    );
    return response.text();
  };
  beforeAll(async () => {
    await settings({});
    await connect();
    const tools = (await (await sync()).json()) as object[];
    for (const tool of tools)
      await sandbox.admin("/servers/remote/approve", tool);
    const agent = (await (
      await sandbox.admin("/agents", { name: "unused" })
    ).json()) as { id: string };
    await grantFakeTools(repo, agent.id);
  });
  it("refreshes once for 20 concurrent calls across two isolates", async () => {
    await settings({ tokenDelay: 50 });
    await expire();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => call(index % 2 ? "a" : "b")),
    );
    for (const text of results) expect(text).toContain('"text":"hi"');
    expect(await refreshes()).toBe(1);
  });
  it("recovers when the server revokes a token that hasn't expired", async () => {
    await upstream(`${AS}/__revoke-access`);
    expect(await call("a")).toContain('"text":"hi"');
    expect(await refreshes()).toBe(1);
    expect(await call("a")).toContain('"text":"hi"');
    expect(await refreshes()).toBe(1);
  });
  it("replaces both tokens, still encrypted", async () => {
    const before = await repo.secrets.snapshot("remote");
    await expire();
    await call("a");
    const after = await repo.secrets.snapshot("remote");
    expect(after.secrets.map((secret) => secret.field).sort()).toEqual([
      "oauth_access",
      "oauth_refresh",
    ]);
    for (const secret of after.secrets) {
      const old = before.secrets.find((item) => item.field === secret.field);
      expect(secret.ciphertext).not.toEqual(old?.ciphertext);
      expect(new TextDecoder().decode(secret.ciphertext)).not.toContain(
        "synthetic",
      );
    }
  });
  it("keeps the grant through an outage and doesn't hammer the server", async () => {
    await settings({ tokenStatus: 503 });
    await expire();
    for (let index = 0; index < 5; index++)
      expect(await call("a")).toContain("Downstream unavailable");
    expect(await refreshes()).toBe(1);
    expect(await credential()).toBe("set");
    // The cooldown is in memory; reconnecting or waiting clears it.
    await settings({});
    await expect
      .poll(() => call("a"), { timeout: 8000, interval: 500 })
      .toContain('"text":"hi"');
  });
  it("drops a result that arrives after the owner disconnected", async () => {
    await settings({ tokenDelay: 400 });
    await expire();
    const pending = call("a");
    await expect.poll(refreshes).toBe(1);
    await sandbox.admin("/servers/remote/credential", undefined, "DELETE");
    expect(await pending).toContain("Downstream unavailable");
    expect((await repo.secrets.snapshot("remote")).secrets).toEqual([]);
    expect(await credential()).toBe("missing");
    await settings({});
    await connect();
  });
  it("forgets a grant the server has ended, and asks only once", async () => {
    await upstream(`${AS}/__revoke-all`);
    for (let index = 0; index < 3; index++)
      expect(await call("a")).toContain("Downstream unavailable");
    expect(await refreshes()).toBe(1);
    expect(await credential()).toBe("missing");
    expect(await repo.oauth.get("remote")).toBeUndefined();
    await connect();
  });
  it("asks the owner again when there is no refresh token", async () => {
    await settings({ issueRefreshToken: false, lifetime: 1 });
    await connect();
    await expire();
    expect(await credential()).toBe("expired");
    expect(await call("a")).toContain("Downstream unavailable");
    expect(await refreshes()).toBe(0);
    await settings({});
    await connect();
  });
  it("forgets the tokens when the server moves to another origin", async () => {
    await sandbox.admin(
      "/servers/remote",
      { url: "https://moved.example/mcp" },
      "PATCH",
    );
    expect((await repo.secrets.snapshot("remote")).secrets).toEqual([]);
    expect(await repo.oauth.get("remote")).toBeUndefined();
  });
});

it("leaves no token, code or client secret in D1, KV or the logs", async () => {
  const dump: string[] = [sandbox.logs.join("\n")];
  const { results: tables } = await sandbox.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'",
    )
    .all<{ name: string }>();
  for (const { name } of tables) {
    const { results } = await sandbox.db
      .prepare(`SELECT * FROM "${name}"`)
      .all();
    dump.push(
      ...results.flatMap((row) =>
        Object.values(row).map((value) =>
          Array.isArray(value)
            ? String.fromCharCode(...(value as number[]))
            : String(value),
        ),
      ),
    );
  }
  expect(dump.join("\n")).toContain("oauth.downstream.refresh");
  for (const secret of SECRETS) expect(dump.join("\n")).not.toContain(secret);
  expect(sandbox.refused).toEqual([]);
});
