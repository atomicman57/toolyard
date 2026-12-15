import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { guardedFetch } from "../../packages/proxy/src/index";
import { oauthClient, ownerBrowser } from "../oauth-browser";
import { e2eSandbox, UPSTREAM_SECRET } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
const echoOnly = [{ toolGlob: "echo", effect: "allow" }] as const;
beforeAll(async () => {
  gateway = await e2eSandbox();
  await gateway.approveTools();
}, 30_000);
afterEach(() => gateway.expectNoLeaks());
afterAll(() => gateway?.dispose());

describe("tools through the official MCP SDK", () => {
  it("stores the upstream credential encrypted", async () => {
    const envelope = await gateway.repo.secrets.get("fake", "bearer");
    expect(envelope).toBeDefined();
    expect(
      new TextDecoder().decode(envelope?.ciphertext ?? new Uint8Array()),
    ).not.toContain(UPSTREAM_SECRET);
  });
  it("replaces the upstream credential without touching approvals", async () => {
    const agent = await gateway.issueAgent("Credential swap", echoOnly);
    const client = await gateway.connect(agent.key);
    const call = () =>
      client.callTool({ name: "demo__echo", arguments: { message: "x" } });
    const store = (value: string) =>
      gateway.admin("/servers/fake/credential", { value }, "PUT");
    await store("revoked-upstream-credential");
    try {
      await expect(call()).rejects.toThrow("Downstream unavailable");
    } finally {
      await store(UPSTREAM_SECRET);
    }
    expect((await call()).content).toEqual([{ type: "text", text: "x" }]);
  });
  it("lists and calls only the tools in the agent's profile", async () => {
    const agent = await gateway.issueAgent("Echo only", echoOnly);
    const client = await gateway.connect(agent.key);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "demo__echo",
    ]);
    const result = await client.callTool({
      name: "demo__echo",
      arguments: { message: "local round trip" },
    });
    expect(result.content).toEqual([
      { type: "text", text: "local round trip" },
    ]);
    await expect(
      client.callTool({ name: "demo__blocked", arguments: {} }),
    ).rejects.toThrow("Tool not found");
  });
  it("doesn't let a wildcard allow a tool that isn't known to be read-only", async () => {
    const agent = await gateway.issueAgent("Wildcard", [
      { toolGlob: "*", effect: "allow" },
    ]);
    const client = await gateway.connect(agent.key);
    const call = () =>
      client.callTool({ name: "demo__echo", arguments: { message: "x" } });
    await expect(call()).rejects.toThrow("Tool not found");
    // The fixture sends no annotations, so only the owner can say it is a read.
    await gateway.admin("/servers/fake/risk", { name: "echo", risk: "read" });
    try {
      expect((await call()).content).toEqual([{ type: "text", text: "x" }]);
    } finally {
      await gateway.admin("/servers/fake/risk", { name: "echo", risk: null });
    }
    await expect(call()).rejects.toThrow("Tool not found");
  });
  it("gives an agent without a profile nothing", async () => {
    const agent = await gateway.admin<{ key: string }>("/agents", {
      name: "No profile",
    });
    const client = await gateway.connect(agent.key);
    expect((await client.listTools()).tools).toEqual([]);
  });
});

describe("definition changes", () => {
  it("notifies the client, quarantines the tool and restores it on approval", async () => {
    const agent = await gateway.issueAgent("Change watcher", echoOnly);
    const client = await gateway.connect(agent.key);
    const tools = async () =>
      (await client.listTools(undefined, { cacheMode: "refresh" })).tools;
    const echo = async () =>
      (await gateway.repo.catalog.list("fake")).find(
        (tool) => tool.name === "echo",
      );
    let notices = 0;
    client.setNotificationHandler(
      "notifications/tools/list_changed",
      async () => {
        notices++;
      },
    );
    const subscription = await client.listen({ toolsListChanged: true });
    try {
      await upstreamWatched();
      await gateway.upstream("/__change?text=Local%20changed%20echo");
      await expect
        .poll(async () => (await echo())?.definition, { timeout: 5000 })
        .toContain("Local changed echo");
      await expect.poll(() => notices, { timeout: 5000 }).toBeGreaterThan(0);
      expect(await tools()).toEqual([]);
      const changed = await echo();
      expect(changed?.approvedFingerprint).toBeNull();
      await gateway.admin("/servers/fake/approve", {
        name: "echo",
        fingerprint: changed?.fingerprint,
      });
      expect((await tools())[0]?.description).toBe("Local changed echo");
    } finally {
      await subscription.close();
    }
  });
});

describe("agent keys", () => {
  it("rotates a key: the old one stops and the new one works", async () => {
    const agent = await gateway.issueAgent("Rotated", echoOnly);
    const rotated = await gateway.admin<{ key: string }>(
      `/agents/${agent.id}/rotate`,
    );
    expect((await gateway.listing(agent.key)).status).toBe(401);
    const client = await gateway.connect(rotated.key);
    expect((await client.listTools()).tools).toHaveLength(1);
  });
  it("revokes a key on the next request", async () => {
    const agent = await gateway.issueAgent("Revoked", echoOnly);
    const client = await gateway.connect(agent.key);
    await gateway.admin(`/agents/${agent.id}/revoke`);
    await expect(
      client.listTools(undefined, { cacheMode: "refresh" }),
    ).rejects.toThrow();
    expect((await gateway.listing(agent.key)).status).toBe(401);
  });
});

describe("OAuth sign-in", () => {
  it("connects an SDK client after the owner consents, until the agent is revoked", async () => {
    const agent = await gateway.issueAgent("OAuth client", echoOnly);
    const app = oauthClient(gateway.sandbox);
    const browser = ownerBrowser(gateway.sandbox);
    const page = await browser.open(await app.begin());
    const client = await app.finish(
      await browser.decide(page, "approve", agent.id),
    );
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        ["demo__echo"],
      );
      const call = () =>
        client.callTool({ name: "demo__echo", arguments: { message: "x" } });
      expect((await call()).content).toEqual([{ type: "text", text: "x" }]);
      await gateway.admin(`/agents/${agent.id}/revoke`);
      await expect(call()).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});

describe("rate limits", () => {
  it("enforces a real local workerd budget of two requests", async () => {
    const agent = await gateway.issueAgent("Budgeted", echoOnly);
    for (const expected of [200, 200, 429]) {
      const response = await gateway.listing(agent.key, {}, "limited");
      expect(response.status).toBe(expected);
      if (expected === 429)
        expect(response.headers.get("Retry-After")).toBe("60");
    }
  });
  it("answers 429 with Retry-After for exhausted client and agent budgets", async () => {
    const agent = await gateway.issueAgent("Exhausted", echoOnly);
    for (const limiter of ["CLIENT_LIMITER", "AGENT_LIMITER"]) {
      const response = await gateway.listing(agent.key, {
        "x-test-limited": limiter,
      });
      expect(response.status, limiter).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
    }
  });
  it.each(["x-test-missing-limiter", "x-test-throwing-limiter"])(
    "fails closed when a limiter binding is unusable (%s)",
    async (header) => {
      const agent = await gateway.issueAgent(`Unusable ${header}`, echoOnly);
      for (const [key, limiter] of [
        [agent.key, "CLIENT_LIMITER"],
        [agent.key, "AGENT_LIMITER"],
        // AUTH_LIMITER is charged only for rejected credentials.
        ["invalid", "AUTH_LIMITER"],
      ] as const)
        expect(
          (await gateway.listing(key, { [header]: limiter })).status,
          limiter,
        ).toBe(503);
    },
  );
});

describe("egress", () => {
  it("counts an allowed call, so the denials below can't pass vacuously", async () => {
    const agent = await gateway.issueAgent("Counted call", echoOnly);
    const client = await gateway.connect(agent.key);
    const before = await gateway.upstream<number>("/__requests");
    await client.callTool({ name: "demo__echo", arguments: { message: "x" } });
    expect(await gateway.upstream<number>("/__requests")).toBeGreaterThan(
      before,
    );
  });
  /** Calls the tool while the upstream is unsafe; nothing may be dialed. */
  async function expectNoDial(name: string) {
    const agent = await gateway.issueAgent(name, echoOnly);
    const client = await gateway.connect(agent.key);
    const before = await gateway.upstream<number>("/__requests");
    await expect(
      client.callTool({ name: "demo__echo", arguments: { message: "x" } }),
    ).rejects.toThrow("Downstream unavailable");
    expect(await gateway.upstream<number>("/__requests")).toBe(before);
  }
  it("denies a call whose upstream now resolves to a private address", async () => {
    // Settle the coordinator's own subscription, so only the call could dial.
    await upstreamWatched();
    await gateway.upstream("/__dns?set=10.0.0.1");
    try {
      await expectNoDial("Rebound upstream");
    } finally {
      await gateway.upstream("/__dns?set=93.184.216.34");
    }
  });
  it("denies a call to a stored private-IP upstream", async () => {
    await upstreamWatched();
    // Admission refuses such URLs, so seed the row as legacy data would be.
    const setUrl = (url: string) =>
      gateway.sandbox.db
        .prepare("UPDATE servers SET url = ? WHERE id = 'fake'")
        .bind(url)
        .run();
    try {
      for (const host of ["10.0.0.1", "169.254.169.254"]) {
        await setUrl(`https://${host}/mcp`);
        await expectNoDial(`Private upstream ${host}`);
      }
    } finally {
      await setUrl("https://fake.example/mcp");
    }
  });
  it("denies a redirect to a private address before a second dial", async () => {
    let dials = 0;
    const redirecting = guardedFetch({
      resolve: async () => ["93.184.216.34"],
      fetch: async () => {
        dials++;
        return new Response(null, {
          status: 302,
          headers: { Location: "https://10.0.0.1/mcp" },
        });
      },
    });
    await expect(redirecting("https://upstream.example/mcp")).rejects.toThrow(
      "Redirect denied",
    );
    expect(dials).toBe(1);
  });
});

it("keeps the production entry closed", async () => {
  const response = await gateway.sandbox.request("/__production");
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "core_contract_unavailable" });
});

it("reached nothing outside the sandbox", () => {
  expect(gateway.sandbox.refused).toEqual([]);
});

/** Waits until the coordinator's upstream subscription is established. */
async function upstreamWatched() {
  await expect
    .poll(
      async () =>
        (await gateway.upstream<{ modern: number }>("/__listeners")).modern,
      { timeout: 5000 },
    )
    .toBe(1);
}
