import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { repositories, workspaceScope } from "../../packages/db/src/index";
import { guardedFetch } from "../../packages/proxy/src/index";
import { registryHarness } from "../registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
const clients: Client[] = [];
const secret = "fake-downstream-credential";
const observed: string[] = [];
let leaked = false;
beforeAll(async () => {
  // Provisions new workspaces, registers the upstream through /admin/servers,
  // and seals its synthetic bearer using the vault repository (no secret HTTP API).
  sandbox = await registryHarness(true, true);
}, 30_000);
afterAll(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
  await sandbox?.dispose();
});

it("runs the local gateway lifecycle through the official MCP SDK", async () => {
  const admin = async (path: string, body?: object, method = "POST") => {
    const response = await sandbox.admin(path, body, method);
    const text = await response.text();
    expect(text.includes(secret), "admin response leaked upstream bearer").toBe(
      false,
    );
    observed.push(text);
    expect(response.status, `admin ${method} ${path}`).toBeGreaterThanOrEqual(
      200,
    );
    expect(response.status, `admin ${method} ${path}`).toBeLessThan(300);
    return text ? JSON.parse(text) : undefined;
  };
  const tools = (await admin("/servers/fake/sync")) as Array<{
    name: string;
    fingerprint: string;
  }>;
  for (const tool of tools) await admin("/servers/fake/approve", tool);
  const profile = (await admin("/profiles", { name: "Echo only" })) as {
    id: string;
  };
  await admin(`/profiles/${profile.id}/rules`, {
    serverGlob: "demo",
    toolGlob: "echo",
    effect: "allow",
    priority: 0,
  });
  const issued = (await admin("/agents", { name: "Local SDK agent" })) as {
    id: string;
    key: string;
  };
  await admin(
    `/agents/${issued.id}/profiles`,
    { profileIds: [profile.id] },
    "PUT",
  );
  const repo = repositories(sandbox.db, workspaceScope("workspace-a"));
  const envelope = await repo.secrets.get("fake", "bearer");
  expect(envelope).toBeDefined();
  expect(
    new TextDecoder().decode(new Uint8Array(envelope?.ciphertext ?? [])),
  ).not.toContain(secret);

  const connect = async (key: string) => {
    const client = new Client(
      { name: "local-e2e-agent", version: "0.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    clients.push(client);
    const localFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const response = await sandbox.request(new URL(request.url).pathname, {
        method: request.method,
        headers: request.headers,
        ...(request.body ? { body: await request.text() } : {}),
      });
      // Keep SSE streaming; buffering here would hide notification failures.
      const headers = new Headers(Object.fromEntries(response.headers));
      const body =
        response.body as unknown as ReadableStream<Uint8Array> | null;
      let tail = "";
      const decoder = new TextDecoder();
      const checked = body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const text = tail + decoder.decode(chunk, { stream: true });
            leaked ||= text.includes(secret);
            tail = text.slice(-secret.length);
            controller.enqueue(chunk);
          },
        }),
      );
      const result = new Response(checked ?? null, {
        status: response.status,
        headers,
      });
      if (!(headers.get("Content-Type") ?? "").includes("text/event-stream")) {
        const text = await result.clone().text();
        expect(
          text.includes(secret),
          "MCP response leaked upstream bearer",
        ).toBe(false);
      }
      return result;
    };
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://gateway.test/mcp"), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
        fetch: localFetch,
      }),
    );
    return client;
  };
  const client = await connect(issued.key);
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
    "demo__echo",
  ]);
  const result = await client.callTool({
    name: "demo__echo",
    arguments: { message: "local round trip" },
  });
  expect(result.content).toEqual([{ type: "text", text: "local round trip" }]);
  expect(JSON.stringify(result)).not.toContain(secret);
  await expect(
    client.callTool({ name: "demo__blocked", arguments: {} }),
  ).rejects.toThrow("Tool not found");
  process.stdout.write(
    "PASS workspace + encrypted secret + profile + SDK initialize/list/call\n",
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
    const fake = await sandbox.mf.getWorker("fake");
    await expect
      .poll(
        async () =>
          (
            (await (
              await fake.fetch("https://fake.example/__listeners", {
                headers: { Authorization: `Bearer ${secret}` },
              })
            ).json()) as { modern: number }
          ).modern,
        { timeout: 5000 },
      )
      .toBe(1);
    await fake.fetch(
      "https://fake.example/__change?text=Local%20changed%20echo",
      {
        headers: { Authorization: `Bearer ${secret}` },
      },
    );
    await expect
      .poll(
        async () =>
          (await repo.catalog.list("fake")).find((tool) => tool.name === "echo")
            ?.definition,
        { timeout: 5000 },
      )
      .toContain("Local changed echo");
    await expect.poll(() => notices, { timeout: 5000 }).toBeGreaterThan(0);
    expect(
      (await client.listTools(undefined, { cacheMode: "refresh" })).tools,
    ).toEqual([]);
    const echo = (await repo.catalog.list("fake")).find(
      (tool) => tool.name === "echo",
    );
    expect(echo?.approvedFingerprint).toBeNull();
    await admin("/servers/fake/approve", {
      name: "echo",
      fingerprint: echo?.fingerprint,
    });
    expect(
      (await client.listTools(undefined, { cacheMode: "refresh" })).tools[0]
        ?.description,
    ).toBe("Local changed echo");
  } finally {
    await subscription.close();
  }
  process.stdout.write(
    "PASS upstream list_changed -> registry sync -> SDK notification + quarantine/approval\n",
  );

  const rotated = (await admin(`/agents/${issued.id}/rotate`)) as {
    key: string;
  };
  const status = async (key: string, headers: Record<string, string> = {}) =>
    sandbox.request("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  expect((await status(issued.key)).status).toBe(401);
  expect((await status(rotated.key)).status).toBe(200);
  const fresh = await connect(rotated.key);
  expect((await fresh.listTools()).tools).toHaveLength(1);
  // Exercise a real local workerd rate-limit binding, with a two-request budget.
  for (const expected of [200, 200, 429]) {
    const response = await sandbox.request(
      "/mcp",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${rotated.key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      "limited",
    );
    expect(response.status).toBe(expected);
    if (expected === 429)
      expect(response.headers.get("Retry-After")).toBe("60");
  }
  for (const limiter of ["CLIENT_LIMITER", "AGENT_LIMITER"]) {
    const limited = await status(rotated.key, { "x-test-limited": limiter });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
  }
  for (const header of ["x-test-missing-limiter", "x-test-throwing-limiter"]) {
    for (const limiter of ["CLIENT_LIMITER", "AGENT_LIMITER"]) {
      expect((await status(rotated.key, { [header]: limiter })).status).toBe(
        503,
      );
    }
    expect((await status("invalid", { [header]: "AUTH_LIMITER" })).status).toBe(
      503,
    );
  }
  await admin(`/agents/${issued.id}/revoke`);
  expect((await status(rotated.key)).status).toBe(401);
  expect((await status(issued.key)).status).toBe(401);
  const production = await sandbox.request("/__production");
  expect(production.status).toBe(503);
  expect(production.headers.get("Cache-Control")).toBe("no-store");
  expect(await production.json()).toEqual({
    error: "core_contract_unavailable",
  });
  process.stdout.write(
    "PASS key rotation/revocation + 429 + unavailable limiters 503 + production 503\n",
  );
  await sandbox.request("/__log-probe");
  await expect
    .poll(() =>
      sandbox.logs.some((line) => line.includes("local-e2e-log-probe")),
    )
    .toBe(true);
  expect(leaked, "MCP stream leaked upstream bearer").toBe(false);
  expect(observed.join("\n")).not.toContain(secret);
  expect(
    sandbox.logs.join("\n").includes(secret),
    "worker logs leaked upstream bearer",
  ).toBe(false);
}, 30_000);

it("denies private destinations and redirects before a second dial", async () => {
  let calls = 0;
  const guarded = guardedFetch({
    resolve: async () => ["10.0.0.1"],
    fetch: async () => {
      calls++;
      return new Response(null);
    },
  });
  await expect(guarded("https://127.0.0.1/mcp")).rejects.toThrow(
    "Unsafe destination",
  );
  await expect(guarded("https://upstream.example/mcp")).rejects.toThrow(
    "Unsafe resolution",
  );
  expect(calls).toBe(0);
  const redirect = guardedFetch({
    resolve: async () => ["93.184.216.34"],
    fetch: async () => {
      calls++;
      return new Response(null, {
        status: 302,
        headers: { Location: "https://10.0.0.1/mcp" },
      });
    },
  });
  await expect(redirect("https://upstream.example/mcp")).rejects.toThrow(
    "Redirect denied",
  );
  expect(calls).toBe(1);
  process.stdout.write(
    "PASS private IP/resolution + redirect-to-private denied\n",
  );
});
