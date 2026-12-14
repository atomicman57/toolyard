import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Database } from "@cloudflare/workers-types";
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
} from "@modelcontextprotocol/server";
import type { GatewayCore } from "@toolyard/core";
import { repositories, type WorkspaceScope } from "@toolyard/db";
import { type Downstream, type Tool, withDownstream } from "@toolyard/proxy";
import { type Keyring, vault } from "@toolyard/vault";
import { createMcpHandler } from "agents/mcp/server";
import { Hono } from "hono";

export interface GatewayBindings {
  DB: D1Database;
}
export interface GatewayDependencies {
  readonly scope: WorkspaceScope;
  readonly core: GatewayCore;
  readonly keyring: Keyring;
  readonly downstreamFetch?: typeof fetch;
}
interface RequestState {
  readonly agentId: string;
  readonly repo: ReturnType<typeof repositories>;
  readonly request: Request;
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
  ): Promise<T> {
    const { repo, request } = current();
    const enabled = (await repo.servers.list()).filter(
      (server) => server.enabled,
    );
    // This slice deliberately supports one bearer HTTP server. Registry aggregation follows.
    const server = enabled[0];
    if (
      enabled.length !== 1 ||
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
          ...(dependencies.downstreamFetch
            ? { fetch: dependencies.downstreamFetch }
            : {}),
        },
        (remote) => operation(remote, server),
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
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "toolyard", version: "0.0.0" },
      {
        capabilities: { tools: {} },
        cacheHints: { "tools/list": { ttlMs: 0, cacheScope: "private" } },
      },
    );
    server.setRequestHandler("tools/list", async () => {
      try {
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
  app.all("/mcp", async (context) => {
    context.header("Cache-Control", "no-store");
    const authorization = context.req.header("Authorization");
    const match = authorization?.match(
      /^Bearer (ty_(?:test|live)_[A-Za-z0-9_-]{43})$/,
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
    return state.run(
      { agentId: agent.id, repo, request: context.req.raw },
      () => handler(context.req.raw, context.env, context.executionCtx),
    );
  });
  return app;
}
