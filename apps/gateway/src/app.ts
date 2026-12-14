import { AsyncLocalStorage } from "node:async_hooks";
import type {
  D1Database,
  DurableObjectNamespace,
} from "@cloudflare/workers-types";
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
} from "@modelcontextprotocol/server";
import type { GatewayCore, RegistryCore } from "@toolyard/core";
import {
  type Server as RegisteredServer,
  repositories,
  type WorkspaceScope,
} from "@toolyard/db";
import {
  type Downstream,
  MAX_ARGUMENT_BYTES,
  type PinnedEgress,
  publicTool,
  type Tool,
  withDownstream,
} from "@toolyard/proxy";
import { type Keyring, vault } from "@toolyard/vault";
import { createMcpHandler } from "agents/mcp/server";
import { Hono } from "hono";
import { boundedBody } from "./body";
import { registryRequest } from "./registry";

export interface GatewayBindings {
  DB: D1Database;
  REGISTRY?: DurableObjectNamespace;
  AUTH_LIMITER: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
}
export interface GatewayDependencies {
  readonly scope: WorkspaceScope;
  readonly core: GatewayCore;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  readonly registryCore?: RegistryCore;
  readonly authenticateAdmin?: (
    request: Request,
    env: GatewayBindings,
  ) => Promise<WorkspaceScope | undefined>;
}
interface RequestState {
  readonly agentId: string;
  readonly repo: ReturnType<typeof repositories>;
  readonly request: Request;
  readonly registry: DurableObjectNamespace | undefined;
}
export async function hashApiKey(key: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  );
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
}
/** All executable core behavior is supplied by owner issue #2. No fallback policy. */
export function createGateway(dependencies: GatewayDependencies) {
  const catalogs = new Map<string, { expires: number; tools: Tool[] }>();
  const state = new AsyncLocalStorage<RequestState>();
  function current(): RequestState {
    const value = state.getStore();
    if (!value) throw new Error("Missing authenticated request");
    return value;
  }
  const notFound = () => new ProtocolError(INVALID_PARAMS, "Tool not found");
  async function downstream<T>(
    operation: (
      remote: Downstream,
      server: Awaited<
        ReturnType<RequestState["repo"]["servers"]["list"]>
      >[number],
    ) => Promise<T>,
    selected?: RegisteredServer,
  ): Promise<T> {
    const { repo, request } = current();
    const enabled = (await repo.servers.list()).filter(
      (server) => server.enabled,
    );
    // This slice deliberately supports one bearer HTTP server. Registry aggregation follows.
    const server = selected ?? enabled[0];
    if (
      (!selected && enabled.length !== 1) ||
      !server ||
      server.transport !== "http" ||
      server.authKind !== "bearer" ||
      !server.url
    )
      throw new Error("Server unavailable");
    const encrypted = await repo.secrets.get(server.id, "bearer");
    if (
      !encrypted ||
      (encrypted.expiresAt !== null && encrypted.expiresAt <= Date.now())
    )
      throw new Error("Credential unavailable");
    const bytes = await vault(dependencies.keyring).open(
      {
        workspaceId: dependencies.scope.workspaceId,
        serverId: server.id,
        field: "bearer",
      },
      encrypted,
    );
    try {
      const bearer = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return await withDownstream(
        {
          url: server.url,
          bearer,
          signal: AbortSignal.any([
            request.signal,
            AbortSignal.timeout(30_000),
          ]),
          egress: dependencies.egress,
        },
        (remote) =>
          operation(
            {
              call: (name, args) => remote.call(name, args),
              watch: (onChange) => remote.watch(onChange),
              list: async () => {
                const key = JSON.stringify([
                  server.id,
                  server.url,
                  encrypted.keyVersion,
                  encrypted.updatedAt,
                ]);
                const cached = catalogs.get(key);
                if (cached && cached.expires > Date.now()) return cached.tools;
                const tools = await remote.list();
                if (catalogs.size >= 64) catalogs.clear();
                catalogs.set(key, { expires: Date.now() + 5_000, tools });
                return tools;
              },
            },
            server,
          ),
      );
    } finally {
      bytes.fill(0);
    }
  }
  async function visible(
    remote: Downstream,
    server: { id: string; slug: string },
  ): Promise<Array<{ tool: Tool; exposed: string }>> {
    const result: Array<{ tool: Tool; exposed: string }> = [];
    for (const tool of await remote.list()) {
      const decision = await dependencies.core.decide({
        agentId: current().agentId,
        workspaceId: dependencies.scope.workspaceId,
        serverId: server.id,
        serverSlug: server.slug,
        toolName: tool.name,
        rules: [],
      });
      // TODO(#4): approval-required calls stay hidden until the owner approval path exists.
      if (decision !== "allow") continue;
      const exposed = dependencies.core.exposedName(server.slug, tool.name);
      if (
        !/^[a-zA-Z0-9_-]{1,64}$/.test(exposed) ||
        result.some((entry) => entry.exposed === exposed)
      )
        throw new Error("Invalid exposed catalog");
      result.push({ tool, exposed });
    }
    return result.sort((a, b) =>
      a.exposed < b.exposed ? -1 : a.exposed > b.exposed ? 1 : 0,
    );
  }
  async function registryEntries() {
    const { repo, agentId } = current();
    if (!dependencies.registryCore)
      throw new Error("Registry core unavailable");
    const servers = await repo.servers.list();
    const result: Array<{
      tool: Tool;
      exposed: string;
      fingerprint: string;
      server: RegisteredServer;
    }> = [];
    for (const entry of await repo.catalog.list()) {
      const server = servers.find((server) => server.id === entry.serverId);
      if (
        !server?.enabled ||
        !entry.present ||
        entry.approvedFingerprint !== entry.fingerprint
      )
        continue;
      if ((await repo.catalog.health(server.id))?.status === "down") continue;
      const tool = publicTool(JSON.parse(entry.definition) as Tool);
      if (
        (await dependencies.core.decide({
          agentId,
          workspaceId: dependencies.scope.workspaceId,
          serverId: server.id,
          serverSlug: server.slug,
          toolName: tool.name,
          rules: [],
        })) !== "allow"
      )
        continue;
      const exposed = dependencies.core.exposedName(server.slug, tool.name);
      if (
        !/^[a-zA-Z0-9_-]{1,64}$/.test(exposed) ||
        result.some((item) => item.exposed === exposed)
      )
        throw new Error("Invalid catalog");
      result.push({ tool, exposed, fingerprint: entry.fingerprint, server });
    }
    if (result.length > 256) throw new Error("Catalog too large");
    return result.sort((a, b) =>
      a.exposed < b.exposed ? -1 : a.exposed > b.exposed ? 1 : 0,
    );
  }
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "toolyard", version: "0.0.0" },
      {
        capabilities: { tools: { listChanged: true } },
        cacheHints: { "tools/list": { ttlMs: 0, cacheScope: "private" } },
      },
    );
    server.setRequestHandler("tools/list", async () => {
      try {
        if (current().registry)
          return {
            tools: (await registryEntries()).map(({ tool, exposed }) => ({
              ...tool,
              name: exposed,
            })),
          };
        return await downstream(async (remote, registered) => ({
          tools: (await visible(remote, registered)).map(
            ({ tool, exposed }) => ({ ...tool, name: exposed }),
          ),
        }));
      } catch {
        throw new ProtocolError(-32603, "Downstream unavailable");
      }
    });
    server.setRequestHandler("tools/call", async (request) => {
      try {
        if (current().registry) {
          const entry = (await registryEntries()).find(
            (item) => item.exposed === request.params.name,
          );
          if (!entry) throw notFound();
          return await downstream(async (remote) => {
            const live = (await remote.list()).find(
              (tool) => tool.name === entry.tool.name,
            );
            if (
              !live ||
              (await dependencies.registryCore?.fingerprint(
                publicTool(live),
              )) !== entry.fingerprint
            ) {
              const namespace = current().registry;
              if (namespace)
                await registryRequest(
                  namespace,
                  dependencies.scope.workspaceId,
                  `/servers/${encodeURIComponent(entry.server.id)}/sync`,
                  "POST",
                );
              throw notFound();
            }
            return remote.call(entry.tool.name, request.params.arguments ?? {});
          }, entry.server);
        }
        return await downstream(async (remote, registered) => {
          const entry = (await visible(remote, registered)).find(
            ({ exposed }) => exposed === request.params.name,
          );
          if (!entry) throw notFound();
          // Arguments only; neither agent credentials nor untrusted request _meta pass downstream.
          return remote.call(entry.tool.name, request.params.arguments ?? {});
        });
      } catch (error) {
        if (error instanceof ProtocolError && error.code === INVALID_PARAMS)
          throw notFound();
        throw new ProtocolError(-32603, "Downstream unavailable");
      }
    });
    return server;
  });
  const app = new Hono<{ Bindings: GatewayBindings }>();
  app.onError(() =>
    Response.json(
      { error: "gateway_unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    ),
  );
  app.all("/admin/*", async (context) => {
    context.header("Cache-Control", "no-store");
    const origin = context.req.header("Origin");
    if (origin && origin !== new URL(context.req.url).origin)
      return context.json({ error: "forbidden" }, 403);
    const scope = await dependencies.authenticateAdmin?.(
      context.req.raw,
      context.env,
    );
    if (
      !scope ||
      scope.workspaceId !== dependencies.scope.workspaceId ||
      !context.env.REGISTRY
    )
      return context.json({ error: "unauthorized" }, 401);
    // Verify the issued scope brand before forwarding; never derive it from URL/body.
    repositories(context.env.DB, scope);
    let body: string | undefined;
    try {
      body =
        context.req.method === "GET"
          ? undefined
          : await boundedBody(context.req.raw, MAX_ARGUMENT_BYTES);
    } catch {
      return context.json({ error: "body_too_large" }, 413);
    }
    if (body && new TextEncoder().encode(body).length > MAX_ARGUMENT_BYTES)
      return context.json({ error: "body_too_large" }, 413);
    const path = new URL(context.req.url).pathname.slice("/admin".length);
    return registryRequest(
      context.env.REGISTRY,
      scope.workspaceId,
      path,
      context.req.method,
      body,
    );
  });
  app.all("/mcp", async (context) => {
    context.header("Cache-Control", "no-store");
    // Throttle BEFORE D1, including unknown but syntactically valid keys. Never key by
    // attacker-controlled bearer: rotating unknown keys must not bypass this budget.
    const limited = await context.env.AUTH_LIMITER.limit({
      key: `auth:${dependencies.scope.workspaceId}:${context.req.header("CF-Connecting-IP") ?? "unknown"}`,
    });
    if (!limited.success) return context.json({ error: "rate_limited" }, 429);
    const authorization = context.req.header("Authorization");
    const match = authorization?.match(
      /^Bearer (ty_(?:test|live)_[A-Za-z0-9_-]{43})$/i,
    );
    if (!match?.[1])
      return context.json({ error: "unauthorized" }, 401, {
        "WWW-Authenticate": 'Bearer realm="toolyard"',
      });
    const repo = repositories(context.env.DB, dependencies.scope);
    const agent = await repo.agents.authenticate(await hashApiKey(match[1]));
    if (!agent)
      return context.json({ error: "unauthorized" }, 401, {
        "WWW-Authenticate": 'Bearer realm="toolyard"',
      });
    // TODO(#3): OAuth authentication joins here, independently of the admin session.
    let rpc:
      | {
          method?: unknown;
          id?: unknown;
          params?: { notifications?: { toolsListChanged?: unknown } };
        }
      | undefined;
    if (context.req.method === "POST") {
      const reader = context.req.raw.clone().body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_ARGUMENT_BYTES + 1024) {
            void reader.cancel();
            return context.json({ error: "body_too_large" }, 413);
          }
          chunks.push(chunk.value);
        }
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const body = new TextDecoder().decode(bytes);
      try {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          return context.json({ error: "invalid_request" }, 400);
        rpc = parsed;
      } catch {
        return context.json({ error: "invalid_json" }, 400);
      }
    }
    if (
      context.env.REGISTRY &&
      (context.req.method === "GET" || rpc?.method === "subscriptions/listen")
    ) {
      const origin = context.req.header("Origin");
      if (origin && origin !== new URL(context.req.url).origin)
        return context.json({ error: "forbidden" }, 403);
      if (
        rpc &&
        (rpc.params?.notifications?.toolsListChanged !== true ||
          (typeof rpc.id !== "string" && typeof rpc.id !== "number"))
      )
        return context.json({ error: "invalid_subscription" }, 400);
      return registryRequest(
        context.env.REGISTRY,
        dependencies.scope.workspaceId,
        "/listen",
        "POST",
        JSON.stringify({
          agent: agent.id,
          ...(rpc ? { subscription: rpc.id } : {}),
        }),
      );
    }
    const response = await state.run(
      {
        agentId: agent.id,
        repo,
        request: context.req.raw,
        registry: context.env.REGISTRY,
      },
      () => handler(context.req.raw, context.env, context.executionCtx),
    );
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  });
  return app;
}
