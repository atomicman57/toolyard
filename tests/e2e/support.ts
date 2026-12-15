import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { expect } from "vitest";
import { repositories, workspaceScope } from "../../packages/db/src/index";
import { registryHarness } from "../registry-harness";

/** The synthetic upstream bearer. Nothing an agent or admin sees may contain it. */
export const UPSTREAM_SECRET = "fake-downstream-credential";
export interface AgentKey {
  readonly id: string;
  readonly key: string;
}
interface Rule {
  readonly serverGlob?: string;
  readonly toolGlob: string;
  readonly effect: "allow" | "deny" | "approve";
}

/** One local gateway plus the admin and SDK helpers every scenario needs. The
 * harness provisions workspaces, then registers the upstream and stores its bearer
 * through /admin/servers.
 */
export async function e2eSandbox(
  options: {
    approvals?: boolean;
    audit?: boolean;
    approvalTtlMs?: number;
    approvalHoldMs?: number;
    origin?: string;
    dashboard?: boolean;
  } = {},
) {
  const sandbox = await registryHarness({ nativeLimiter: true, ...options });
  const clients: Client[] = [];
  const leaks: string[] = [];
  const inspect = (where: string, text: string) => {
    if (text.includes(UPSTREAM_SECRET)) leaks.push(where);
  };

  /** Admin call that must succeed; returns the parsed body. */
  async function admin<T>(
    path: string,
    body?: object,
    method = "POST",
  ): Promise<T> {
    const response = await sandbox.admin(path, body, method);
    const text = await response.text();
    inspect(`admin ${method} ${path}`, text);
    expect(response.ok, `admin ${method} ${path}: ${response.status}`).toBe(
      true,
    );
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Sends SDK traffic through the gateway's fetch boundary, watching every
   * chunk for the upstream bearer without buffering SSE: buffering here would
   * hide notification failures.
   */
  const localFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const response = await sandbox.request(path, {
      method: request.method,
      headers: request.headers,
      ...(request.body ? { body: await request.text() } : {}),
    });
    const decoder = new TextDecoder();
    let tail = "";
    const body = response.body as unknown as ReadableStream<Uint8Array> | null;
    return new Response(
      body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const text = tail + decoder.decode(chunk, { stream: true });
            inspect(`${request.method} ${path}`, text);
            tail = text.slice(-UPSTREAM_SECRET.length);
            controller.enqueue(chunk);
          },
        }),
      ) ?? null,
      {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      },
    );
  };

  return {
    sandbox,
    admin,
    repo: repositories(sandbox.db, workspaceScope("workspace-a")),
    /** Syncs the upstream and approves each current definition. */
    async approveTools(): Promise<void> {
      const tools =
        await admin<
          Array<{
            name: string;
            fingerprint: string;
            approvedFingerprint: string | null;
          }>
        >("/servers/fake/sync");
      for (const tool of tools)
        if (!tool.approvedFingerprint)
          await admin("/servers/fake/approve", tool);
    },
    /** A new agent whose only profile holds exactly these rules. */
    async issueAgent(name: string, rules: readonly Rule[]): Promise<AgentKey> {
      const profile = await admin<{ id: string }>("/profiles", { name });
      for (const rule of rules)
        await admin(`/profiles/${profile.id}/rules`, {
          serverGlob: "demo",
          priority: 0,
          ...rule,
        });
      const agent = await admin<AgentKey>("/agents", { name });
      await admin(
        `/agents/${agent.id}/profiles`,
        { profileIds: [profile.id] },
        "PUT",
      );
      return agent;
    },
    /** An official SDK client, initialized with this agent key. */
    async connect(
      key: string,
      headers: Record<string, string> = {},
    ): Promise<Client> {
      const client = new Client(
        { name: "local-e2e-agent", version: "0.0.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL("https://gateway.test/mcp"), {
          requestInit: {
            headers: { ...headers, Authorization: `Bearer ${key}` },
          },
          fetch: localFetch,
        }),
      );
      return client;
    },
    /** A raw tools/list, for asserting HTTP status and headers. */
    listing: (
      key: string,
      headers: Record<string, string> = {},
      isolate = "a",
    ) =>
      sandbox.request(
        "/mcp",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
        isolate,
      ),
    /** Control routes of the synthetic upstream. */
    async upstream<T>(path: string): Promise<T> {
      const worker = await sandbox.mf.getWorker("fake");
      const response = await worker.fetch(`https://fake.example${path}`, {
        headers: { Authorization: `Bearer ${UPSTREAM_SECRET}` },
      });
      return (await response.json()) as T;
    },
    /** Fails if any response, stream or worker log carried the upstream bearer.
     * The probe first proves that worker logs are being captured at all.
     */
    async expectNoLeaks(): Promise<void> {
      const probes = () =>
        sandbox.logs.filter((line) => line.includes("local-e2e-log-probe"))
          .length;
      const before = probes();
      await sandbox.request("/__log-probe");
      await expect.poll(probes).toBeGreaterThan(before);
      expect(leaks, "responses that leaked the upstream bearer").toEqual([]);
      expect(
        sandbox.logs.some((line) => line.includes(UPSTREAM_SECRET)),
        "worker logs leaked the upstream bearer",
      ).toBe(false);
    },
    async dispose(): Promise<void> {
      await Promise.allSettled(clients.map((client) => client.close()));
      await sandbox.dispose();
    },
  };
}
