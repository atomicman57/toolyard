import { afterAll, beforeAll, expect, it } from "vitest";
import { OWNER_TOKEN } from "../fixtures/owner";
import { ownerBrowser } from "../oauth-browser";
import { e2eSandbox } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
beforeAll(async () => {
  gateway = await e2eSandbox();
}, 30_000);
afterAll(() => gateway?.dispose());
it("connects an OAuth upstream, calls through the SDK and rotates an expired token", async () => {
  await gateway.admin("/servers", {
    id: "remote",
    slug: "oauth-demo",
    displayName: "OAuth demo",
    transport: "http",
    url: "https://oauth.example/mcp",
    authKind: "oauth",
    enabled: true,
  });
  const begun = await gateway.admin<{ authorizationUrl: string }>(
    "/servers/remote/oauth/connect",
    {},
  );
  const upstream = await gateway.sandbox.mf.getWorker("fake");
  const consent = await upstream.fetch(begun.authorizationUrl, {
    redirect: "manual",
  });
  expect(consent.status).toBe(302);
  const callback = new URL(consent.headers.get("Location") ?? "");
  const browser = ownerBrowser(gateway.sandbox);
  await browser.post("/sign-in", {
    next: "/authorize?x=1",
    token: OWNER_TOKEN,
  });
  expect(
    (await browser.visit(callback.pathname + callback.search)).status,
  ).toBe(200);
  const tools = await gateway.admin<
    Array<{ name: string; fingerprint: string }>
  >("/servers/remote/sync");
  for (const tool of tools)
    await gateway.admin("/servers/remote/approve", tool);
  // The regular fake is disabled so the exposed name belongs to this server alone.
  await gateway.admin("/servers/fake", { enabled: false }, "PATCH");
  const agent = await gateway.issueAgent("OAuth downstream", [
    { serverGlob: "oauth-demo", toolGlob: "echo", effect: "allow" },
  ]);
  const client = await gateway.connect(agent.key);
  const call = () =>
    client.callTool({
      name: "oauth-demo__echo",
      arguments: { message: "OAuth round trip" },
    });
  expect((await call()).content).toEqual([
    { type: "text", text: "OAuth round trip" },
  ]);
  await gateway.sandbox.db
    .prepare("UPDATE secrets SET expires_at = 1 WHERE field = 'oauth_access'")
    .run();
  expect((await call()).content).toEqual([
    { type: "text", text: "OAuth round trip" },
  ]);
  const counts = (await (
    await upstream.fetch("https://as.example/__requests")
  ).json()) as Record<string, number>;
  expect(counts["refresh_token"]).toBe(1);
  await gateway.admin("/servers/remote/credential", undefined, "DELETE");
  await expect(call()).rejects.toThrow("Downstream unavailable");
  await gateway.expectNoLeaks();
});
