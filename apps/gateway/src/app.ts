import { hashApiKey, sameHash } from "./keys";

export { hashApiKey } from "./keys";

import { AsyncLocalStorage } from "node:async_hooks";
import type {
  D1Database,
  DurableObjectNamespace,
  KVNamespace,
  Queue,
} from "@cloudflare/workers-types";
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
} from "@modelcontextprotocol/server";
import {
  type GatewayCore,
  type PolicyRule,
  type RegistryCore,
  toolRisk,
} from "@toolyard/core";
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
} from "@toolyard/proxy";
import {
  type AuditEvent,
  eventPayload,
  type Span,
  traceContext,
} from "@toolyard/telemetry";
import type { Keyring } from "@toolyard/vault";
import { createMcpHandler } from "agents/mcp/server";
import { type Context, Hono } from "hono";
import ipaddr from "ipaddr.js";
import type { AgentOAuth, OAuthBindings } from "./agent-oauth";
import {
  approvalRequest,
  PendingApprovalLimitError,
  requireApproval,
} from "./approvals";
import { keyedArgumentsHash } from "./arguments";
import { boundedBody } from "./body";
import { connectServer } from "./credentials";
import {
  CALLBACK_PATH,
  CLIENT_METADATA_PATH,
  clientDocument,
} from "./downstream-oauth";
import { type GatewayEvent, journalEvent } from "./events";
import { registryRequest } from "./registry";

export interface RateLimiter {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}
/** Budgets are configured in wrangler.jsonc; all three key by workspace. */
export interface GatewayBindings {
  DB: D1Database;
  REGISTRY?: DurableObjectNamespace;
  APPROVALS?: DurableObjectNamespace;
  CONNECTORS?: DurableObjectNamespace;
  EVENTS?: Queue<GatewayEvent>;
  /** Clients, grants and token hashes; required once `oauth` is composed. */
  OAUTH_KV?: KVNamespace;
  /** Every request, before D1: bounds database reads per client network. */
  CLIENT_LIMITER: RateLimiter;
  /** Strict: charged only by missing, malformed or rejected credentials. */
  AUTH_LIMITER: RateLimiter;
  /** Looser: charged per authenticated agent, independent of client address. */
  AGENT_LIMITER: RateLimiter;
  TOOL_LIMITER?: RateLimiter;
}
/** Matches the `period` of every limiter in wrangler.jsonc. */
export const RATE_LIMIT_PERIOD_SECONDS = 60;
export interface GatewayDependencies {
  readonly scope: WorkspaceScope;
  readonly core: GatewayCore;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  /** Registry mode: pinned, approved catalogs from D1 via the REGISTRY Durable
   * Object, with list_changed fan-out. Without it the gateway proxies exactly one
   * enabled server live. The mode is fixed at composition, never inferred from
   * which bindings happen to exist.
   */
  readonly registry?: { readonly core: RegistryCore };
  /** OAuth 2.1 sign-in for agents, beside API keys. Without it only keys work. */
  readonly oauth?: AgentOAuth;
  readonly ownerRoutes?: (
    request: Request,
    repo: ReturnType<typeof repositories>,
  ) => Promise<Response>;
  readonly audit?: boolean;
  readonly toolLimits?: boolean;
  readonly approvals?: { readonly holdMs?: number };
  readonly authenticateAdmin?: (
    request: Request,
    env: GatewayBindings,
  ) => Promise<WorkspaceScope | undefined>;
}
interface RequestState {
  readonly agentId: string;
  rules: readonly PolicyRule[];
  readonly repo: ReturnType<typeof repositories>;
  readonly request: Request;
  readonly registry: DurableObjectNamespace | undefined;
  readonly approvals: DurableObjectNamespace | undefined;
  readonly connectors: DurableObjectNamespace | undefined;
  readonly events: Queue<GatewayEvent> | undefined;
  readonly spans: Span[];
  trace?: Span;
  approvalId?: string;
}
/** Rate-limit bucket for the trusted Cloudflare client address. IPv6 clients
 * control a whole /64, so they share one bucket; IPv4 (and IPv4-mapped IPv6)
 * buckets by address. Returns undefined when the address is missing or invalid,
 * so callers can refuse instead of pooling unattributable traffic together.
 */
export function clientBucket(value: string | undefined): string | undefined {
  if (!value || !ipaddr.isValid(value)) return undefined;
  const address = ipaddr.process(value);
  if (address.kind() === "ipv4") return address.toString();
  const network = address.toByteArray().slice(0, 8);
  return `${ipaddr.fromByteArray([...network, 0, 0, 0, 0, 0, 0, 0, 0]).toString()}/64`;
}
type GatewayContext = Context<{ Bindings: GatewayBindings }>;
/** The auth scheme is case-insensitive (RFC 9110 section 11.1), so `bearer` and
 * `BEARER` are accepted. The key is not: its prefix and body are matched exactly
 * and hashed byte for byte.
 */
export function apiKey(authorization: string | undefined): string | undefined {
  const separator = authorization?.indexOf(" ") ?? -1;
  if (!authorization || separator < 0) return undefined;
  const key = authorization.slice(separator + 1);
  return authorization.slice(0, separator).toLowerCase() === "bearer" &&
    /^ty_(?:test|live)_[A-Za-z0-9_-]{43}$/.test(key)
    ? key
    : undefined;
}
/** An OAuth access token. Never called for text shaped like an API key, so a
 * mistyped key isn't looked up as a token.
 */
function accessToken(authorization: string | undefined): string | undefined {
  const token = /^bearer ([A-Za-z0-9._~+/:=-]{16,512})$/i.exec(
    authorization ?? "",
  )?.[1];
  return token?.startsWith("ty_") ? undefined : token;
}
/** Core is injected so tests can observe decisions. There is no fallback policy. */
export function createGateway(dependencies: GatewayDependencies) {
  const catalogs = new Map<string, { expires: number; tools: Tool[] }>();
  const state = new AsyncLocalStorage<RequestState>();
  function current(): RequestState {
    const value = state.getStore();
    if (!value) throw new Error("Missing authenticated request");
    return value;
  }
  const notFound = () => new ProtocolError(INVALID_PARAMS, "Tool not found");
  /** `server` pins the call to one registered server; `fresh` bypasses the
   * short list cache, for checks that must see the upstream as it is now.
   */
  async function downstream<T>(
    operation: (
      remote: Downstream,
      server: Awaited<
        ReturnType<RequestState["repo"]["servers"]["list"]>
      >[number],
    ) => Promise<T>,
    options: { server?: RegisteredServer; fresh?: boolean } = {},
  ): Promise<T> {
    const selected = options.server;
    const { repo, request } = current();
    const enabled = (await repo.servers.list()).filter(
      (server) => server.enabled,
    );
    // Without a registry, exactly one enabled server is proxied live.
    const server = selected ?? enabled[0];
    if ((!selected && enabled.length !== 1) || !server)
      throw new Error("Server unavailable");
    return connectServer(
      server.id,
      {
        repo,
        workspaceId: dependencies.scope.workspaceId,
        keyring: dependencies.keyring,
        egress: dependencies.egress,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        ...(current().connectors ? { connectors: current().connectors! } : {}),
        refresh: async (serverId, seen) => {
          const namespace = current().registry;
          if (!registry || !namespace) return false;
          const response = await registryRequest(
            namespace,
            dependencies.scope.workspaceId,
            `/servers/${encodeURIComponent(serverId)}/oauth/refresh`,
            "POST",
            JSON.stringify({ seen }),
          );
          return (
            response.ok &&
            ((await response.json()) as { refreshed?: unknown }).refreshed ===
              true
          );
        },
      },
      (connection) =>
        operation(
          {
            call: async (name, args) => {
              const namespace = current().registry;
              let leaseId: string | undefined;
              if (registry && namespace) {
                const until = Date.now() + 2000;
                for (;;) {
                  current().request.signal.throwIfAborted();
                  const lease = await registryRequest(
                    namespace,
                    dependencies.scope.workspaceId,
                    "/leases",
                    "POST",
                    JSON.stringify({
                      serverId: connection.server.id,
                      agentId: current().agentId,
                    }),
                  );
                  if (lease.ok) {
                    leaseId = ((await lease.json()) as { id: string }).id;
                    break;
                  }
                  if (lease.status !== 429 || Date.now() >= until)
                    throw new Error("Server busy");
                  await new Promise((resolve) => setTimeout(resolve, 100));
                }
              }
              try {
                const parent = current().trace;
                if (!parent) return await connection.remote.call(name, args);
                const span: Span = {
                  traceId: parent.traceId,
                  spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
                  parentSpanId: parent.spanId,
                  name: `execute_tool ${name}`,
                  kind: 3,
                  startMs: Date.now(),
                  endMs: Date.now(),
                  tool: dependencies.core.exposedName(
                    connection.server.slug,
                    name,
                  ),
                  error: true,
                };
                try {
                  const result = await connection.remote.call(
                    name,
                    args,
                    `00-${span.traceId}-${span.spanId}-01`,
                  );
                  span.error = result.isError === true;
                  return result;
                } finally {
                  span.endMs = Date.now();
                  current().spans.push(span);
                }
              } finally {
                // A failed release must not hide the result of a call that has
                // already run. The lease expires by itself.
                if (leaseId && namespace)
                  await registryRequest(
                    namespace,
                    dependencies.scope.workspaceId,
                    "/leases",
                    "POST",
                    JSON.stringify({
                      serverId: connection.server.id,
                      release: leaseId,
                    }),
                  ).catch(() => {});
              }
            },
            list: async () => {
              if (options.fresh) return connection.remote.list();
              const cached = catalogs.get(connection.version);
              if (cached && cached.expires > Date.now()) return cached.tools;
              const tools = await connection.remote.list();
              if (catalogs.size >= 64) catalogs.clear();
              catalogs.set(connection.version, {
                expires: Date.now() + 5_000,
                tools,
              });
              return tools;
            },
          },
          connection.server,
        ),
    );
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
        risk: toolRisk(tool.annotations),
        rules: current().rules,
      });
      // Approval-required tools are visible only when approval handling exists.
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
    const [servers, catalog, health] = await Promise.all([
      repo.servers.list(),
      repo.catalog.list(),
      repo.catalog.healthAll(),
    ]);
    const down = new Set(
      health
        .filter((entry) => entry.status === "down")
        .map((entry) => entry.serverId),
    );
    const result: Array<{
      tool: Tool;
      exposed: string;
      fingerprint: string;
      decision: "allow" | "approve";
      server: RegisteredServer;
    }> = [];
    for (const entry of catalog) {
      const server = servers.find((server) => server.id === entry.serverId);
      if (
        !server?.enabled ||
        down.has(server.id) ||
        entry.approvedDefinition === null ||
        entry.approvedFingerprint !== entry.fingerprint
      )
        continue;
      // Serve the exact text the admin approved, never the latest observation.
      const tool = publicTool(JSON.parse(entry.approvedDefinition) as Tool);
      const decision = await dependencies.core.decide({
        agentId,
        workspaceId: dependencies.scope.workspaceId,
        serverId: server.id,
        serverSlug: server.slug,
        toolName: tool.name,
        risk: toolRisk(tool.annotations, entry.risk),
        rules: current().rules,
      });
      if (
        decision === "deny" ||
        (decision === "approve" && !dependencies.approvals)
      )
        continue;
      const exposed = dependencies.core.exposedName(server.slug, tool.name);
      if (
        !/^[a-zA-Z0-9_-]{1,64}$/.test(exposed) ||
        result.some((item) => item.exposed === exposed)
      )
        throw new Error("Invalid catalog");
      result.push({
        tool,
        exposed,
        fingerprint: entry.fingerprint,
        server,
        decision,
      });
    }
    if (result.length > 256) throw new Error("Catalog too large");
    return result.sort((a, b) =>
      a.exposed < b.exposed ? -1 : a.exposed > b.exposed ? 1 : 0,
    );
  }
  const registry = dependencies.registry;
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "toolyard", version: "0.0.0" },
      {
        // Only registry mode has a change feed to announce.
        capabilities: { tools: registry ? { listChanged: true } : {} },
        cacheHints: { "tools/list": { ttlMs: 0, cacheScope: "private" } },
      },
    );
    server.setRequestHandler("tools/list", async () => {
      try {
        if (registry)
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
      const invoke = async () => {
        try {
          if (registry) {
            const entry = (await registryEntries()).find(
              (item) => item.exposed === request.params.name,
            );
            if (!entry) throw notFound();
            const namespace = current().registry;
            if (!namespace) throw new Error("Registry unavailable");
            // Re-read the live definition, bypassing the list cache, so a change
            // made since the last sync can't run under the old approval.
            return await downstream(
              async (remote) => {
                const verifyLive = async () => {
                  const live = (await remote.list()).find(
                    (tool) => tool.name === entry.tool.name,
                  );
                  if (
                    !live ||
                    (await registry.core.fingerprint(publicTool(live))) !==
                      entry.fingerprint
                  ) {
                    await registryRequest(
                      namespace,
                      dependencies.scope.workspaceId,
                      `/servers/${encodeURIComponent(entry.server.id)}/sync`,
                      "POST",
                    );
                    throw notFound();
                  }
                };
                await verifyLive();
                if (entry.decision === "approve") {
                  const approvals = current().approvals;
                  if (!approvals) throw new Error("Approval unavailable");
                  const operation =
                    request.params._meta?.["toolyard/operationId"] ?? "";
                  if (
                    typeof operation !== "string" ||
                    !/^[a-zA-Z0-9_-]{0,128}$/.test(operation)
                  )
                    throw notFound();
                  const pending = await requireApproval(
                    approvals,
                    dependencies.scope.workspaceId,
                    {
                      agentId: current().agentId,
                      serverId: entry.server.id,
                      tool: entry.tool.name,
                      exposed: entry.exposed,
                      fingerprint: entry.fingerprint,
                      args: request.params.arguments ?? {},
                      operationId: operation,
                    },
                    current().request.signal,
                    dependencies.approvals?.holdMs,
                    async () => {
                      // A hold may span a revocation or policy/catalog edit. Check all
                      // authorization again before spending the single-use decision.
                      const agent = await current().repo.agents.get(
                        current().agentId,
                      );
                      if (!agent || agent.revokedAt !== null) throw notFound();
                      current().rules = await current().repo.profiles.forAgent(
                        current().agentId,
                      );
                      const fresh = (await registryEntries()).find(
                        (item) =>
                          item.exposed === entry.exposed &&
                          item.fingerprint === entry.fingerprint,
                      );
                      if (!fresh) throw notFound();
                      await verifyLive();
                    },
                    (id) => {
                      current().approvalId = id;
                    },
                  );
                  if (pending) return pending;
                }
                return remote.call(
                  entry.tool.name,
                  request.params.arguments ?? {},
                );
              },
              { server: entry.server, fresh: true },
            );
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
          if (error instanceof PendingApprovalLimitError)
            throw new ProtocolError(-32000, "Pending approval limit reached");
          if (error instanceof ProtocolError && error.code === INVALID_PARAMS)
            throw notFound();
          throw new ProtocolError(-32603, "Downstream unavailable");
        }
      };
      if (!dependencies.audit) return invoke();
      const context = current();
      if (!context.registry || !context.events)
        throw new ProtocolError(-32603, "Audit unavailable");
      const id = crypto.randomUUID();
      const at = Date.now();
      const tool = /^[a-zA-Z0-9_-]{1,64}$/.test(request.params.name)
        ? request.params.name
        : "unknown";
      const base = {
        at,
        kind: "call" as const,
        agentId: context.agentId,
        tool,
        argsHash: await keyedArgumentsHash(
          dependencies.keyring,
          dependencies.scope.workspaceId,
          request.params.arguments ?? {},
        ),
      };
      const trace = traceContext(
        request.params._meta?.["traceparent"] ??
          context.request.headers.get("traceparent"),
      );
      const span: Span = {
        traceId: trace?.traceId ?? crypto.randomUUID().replaceAll("-", ""),
        spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
        ...(trace ? { parentSpanId: trace.parentSpanId } : {}),
        name: `execute_tool ${tool}`,
        kind: 2,
        startMs: at,
        endMs: at,
        tool,
        error: true,
      };
      context.trace = span;
      const started: AuditEvent = {
        ...base,
        id: `${id}:started`,
        status: "started",
      };
      await journalEvent(
        context.registry,
        dependencies.scope.workspaceId,
        started,
      );
      let status = "error";
      let approvalId: string | undefined;
      try {
        const result = await invoke();
        const approval = (
          result.structuredContent as
            | { approval?: { id?: string; status?: string } }
            | undefined
        )?.approval;
        status = approval?.status ?? (result.isError ? "error" : "ok");
        approvalId = current().approvalId ?? approval?.id;
        span.error = result.isError === true;
        return result;
      } finally {
        span.endMs = Date.now();
        const event: GatewayEvent = {
          workspaceId: dependencies.scope.workspaceId,
          event: {
            ...base,
            id: `${id}:finished`,
            at: span.endMs,
            status,
            durationMs: span.endMs - at,
            ...(approvalId ? { approvalId } : {}),
          },
          spans: [span, ...context.spans],
        };
        try {
          await context.events.send(event);
        } catch {
          try {
            await journalEvent(
              context.registry,
              dependencies.scope.workspaceId,
              event.event,
            );
          } catch {
            // The call has already run. An error here would hide its real outcome
            // and invite a retry of a side effect, so log the completion instead.
            // Its `started` row is in the journal without a `finished` one.
            console.error(
              JSON.stringify({
                event: "audit.completion_lost",
                workspaceId: dependencies.scope.workspaceId,
                payload: eventPayload(event.event),
              }),
            );
          }
        }
      }
    });
    return server;
  });
  const { oauth } = dependencies;
  const oauthBindings = (env: GatewayBindings): OAuthBindings => {
    if (!env.OAUTH_KV) throw new Error("OAuth storage unavailable");
    return { OAUTH_KV: env.OAUTH_KV };
  };
  const app = new Hono<{ Bindings: GatewayBindings }>();
  app.onError(() =>
    Response.json(
      { error: "gateway_unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    ),
  );
  const limited = (context: GatewayContext) =>
    context.json({ error: "rate_limited" }, 429, {
      "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS),
    });
  const unauthorized = async (
    context: GatewayContext,
    bucket: string,
    error?: "invalid_token" | "insufficient_scope",
  ) =>
    (await context.env.AUTH_LIMITER.limit({ key: bucket })).success
      ? context.json(
          { error: error === "insufficient_scope" ? error : "unauthorized" },
          error === "insufficient_scope" ? 403 : 401,
          {
            "WWW-Authenticate":
              oauth?.challenge(error) ?? 'Bearer realm="toolyard"',
          },
        )
      : limited(context);
  /** Per-client buckets shared by /mcp and /admin; undefined means refuse. */
  function clientKey(context: GatewayContext): string | undefined {
    const client = clientBucket(context.req.header("CF-Connecting-IP"));
    return client && `${dependencies.scope.workspaceId}:${client}`;
  }
  app.all("/owner/*", async (context) => {
    const bucket = clientKey(context);
    if (!bucket || !dependencies.ownerRoutes)
      return context.json({ error: "owner_unavailable" }, 503);
    if (
      !(await context.env.CLIENT_LIMITER.limit({ key: bucket })).success ||
      (new URL(context.req.url).pathname.startsWith("/owner/authentication/") &&
        !(await context.env.AUTH_LIMITER.limit({ key: `${bucket}:owner` }))
          .success)
    )
      return limited(context);
    return dependencies.ownerRoutes(
      context.req.raw,
      repositories(context.env.DB, dependencies.scope),
    );
  });
  app.get("/connectors/:device", async (context) => {
    const bucket = clientKey(context);
    if (!bucket || !context.env.CONNECTORS)
      return context.json({ error: "connector_unavailable" }, 503);
    if (!(await context.env.CLIENT_LIMITER.limit({ key: bucket })).success)
      return limited(context);
    if (context.req.header("Origin"))
      return context.json({ error: "forbidden" }, 403);
    const token = /^Bearer (tyd_[A-Za-z0-9_-]{43})$/i.exec(
      context.req.header("Authorization") ?? "",
    )?.[1];
    const device = await repositories(
      context.env.DB,
      dependencies.scope,
    ).devices.get(context.req.param("device"));
    if (
      !token ||
      !device ||
      device.revokedAt !== null ||
      !sameHash(await hashApiKey(token), device.tokenHash)
    )
      return unauthorized(context, bucket);
    const stub = context.env.CONNECTORS.get(
      context.env.CONNECTORS.idFromName(
        `${dependencies.scope.workspaceId}:${device.id}`,
      ),
    );
    return (await stub.fetch("https://connector.internal/socket", {
      headers: Object.fromEntries(context.req.raw.headers),
    })) as unknown as Response;
  });
  app.all("/admin/*", async (context) => {
    context.header("Cache-Control", "no-store");
    const bucket = clientKey(context);
    if (!bucket)
      return context.json({ error: "client_address_unavailable" }, 503);
    if (!(await context.env.CLIENT_LIMITER.limit({ key: bucket })).success)
      return limited(context);
    const origin = context.req.header("Origin");
    if (origin && origin !== new URL(context.req.url).origin)
      return context.json({ error: "forbidden" }, 403);
    if (!registry || !context.env.REGISTRY)
      return context.json({ error: "registry_unavailable" }, 503);
    const scope = await dependencies.authenticateAdmin?.(
      context.req.raw,
      context.env,
    );
    // Failed admin authentication spends the same strict budget as /mcp.
    if (!scope || scope.workspaceId !== dependencies.scope.workspaceId)
      return (await context.env.AUTH_LIMITER.limit({ key: bucket })).success
        ? context.json({ error: "unauthorized" }, 401)
        : limited(context);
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
    if (
      path === "/events" ||
      path.startsWith("/events/") ||
      path === "/leases" ||
      path.startsWith("/leases/")
    )
      return context.json({ error: "not_found" }, 404);
    if (path === "/approvals" || path.startsWith("/approvals/")) {
      if (!dependencies.approvals || !context.env.APPROVALS)
        return context.json({ error: "approval_unavailable" }, 503);
      const route = path.slice("/approvals".length) || "/";
      if (
        (context.req.method === "GET" &&
          (route === "/" || route === "/events")) ||
        (context.req.method === "POST" &&
          /^\/[a-f0-9]{64}\/(approved|denied)$/.test(route))
      ) {
        return approvalRequest(
          context.env.APPROVALS,
          scope.workspaceId,
          route + new URL(context.req.url).search,
          context.req.method === "POST" ? {} : undefined,
        );
      }
      return context.json({ error: "not_found" }, 404);
    }
    const [, agentId, resource, grantId] =
      /^\/agents\/([a-zA-Z0-9-]{1,64})\/(grants|revoke)(?:\/([a-zA-Z0-9_-]{1,128}))?$/.exec(
        path,
      ) ?? [];
    if (oauth && agentId && resource === "grants") {
      const env = oauthBindings(context.env);
      if (context.req.method === "GET" && !grantId)
        return context.json(await oauth.grants.list(agentId, env));
      if (context.req.method === "DELETE" && grantId) {
        await oauth.grants.revoke(agentId, grantId, env);
        return context.body(null, 204);
      }
      return context.json({ error: "not_found" }, 404);
    }
    const response = await registryRequest(
      context.env.REGISTRY,
      scope.workspaceId,
      path + new URL(context.req.url).search,
      context.req.method,
      body,
    );
    if (oauth && agentId && resource === "revoke" && response.ok) {
      // Every request re-checks the agent in D1, so access has already ended. This
      // only clears what is left in KV, and expiry would do it later anyway.
      const env = oauthBindings(context.env);
      for (const grant of await oauth.grants.list(agentId, env))
        await oauth.grants.revoke(agentId, grant.id, env);
    }
    return response;
  });
  if (oauth) {
    const metadata = "/.well-known/oauth-protected-resource";
    /** Every public OAuth route spends the per-client budget before any storage. */
    const admit = async (context: GatewayContext) => {
      const bucket = clientKey(context);
      if (!bucket)
        return context.json({ error: "client_address_unavailable" }, 503);
      return (await context.env.CLIENT_LIMITER.limit({ key: bucket })).success
        ? bucket
        : limited(context);
    };
    for (const path of [metadata, `${metadata}/mcp`])
      app.get(path, async (context) => {
        const admitted = await admit(context);
        return typeof admitted === "string"
          ? oauth.protectedResource()
          : admitted;
      });
    app.all("/authorize", async (context) => {
      const admitted = await admit(context);
      return typeof admitted === "string"
        ? oauth.authorize(
            context.req.raw,
            oauthBindings(context.env),
            repositories(context.env.DB, dependencies.scope),
          )
        : admitted;
    });
    app.all("/sign-in", async (context) => {
      const admitted = await admit(context);
      if (typeof admitted !== "string") return admitted;
      const { failed, response } = await oauth.signIn(
        context.req.raw,
        repositories(context.env.DB, dependencies.scope),
      );
      return failed &&
        !(await context.env.AUTH_LIMITER.limit({ key: admitted })).success
        ? limited(context)
        : response;
    });
    app.get(CLIENT_METADATA_PATH, async (context) => {
      const admitted = await admit(context);
      return typeof admitted === "string"
        ? context.json(clientDocument(oauth.issuer), 200, {
            "Cache-Control": "public, max-age=3600",
          })
        : admitted;
    });
    app.get(CALLBACK_PATH, async (context) => {
      const admitted = await admit(context);
      if (typeof admitted !== "string") return admitted;
      const namespace = context.env.REGISTRY;
      if (!registry || !namespace)
        return context.json({ error: "registry_unavailable" }, 503);
      return oauth.connected(
        context.req.raw,
        repositories(context.env.DB, dependencies.scope),
        (body) =>
          registryRequest(
            namespace,
            dependencies.scope.workspaceId,
            CALLBACK_PATH,
            "POST",
            body,
          ),
      );
    });
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/oauth/token",
      "/oauth/register",
    ])
      app.all(path, async (context) => {
        const admitted = await admit(context);
        if (typeof admitted !== "string") return admitted;
        // Anyone may register, and each registration is stored, so it spends the
        // strict budget.
        if (
          path === "/oauth/register" &&
          context.req.method === "POST" &&
          !(await context.env.AUTH_LIMITER.limit({ key: admitted })).success
        )
          return limited(context);
        return oauth.protocol(
          context.req.raw,
          oauthBindings(context.env),
          context.executionCtx as Parameters<typeof oauth.protocol>[2],
        );
      });
  }
  app.all("/mcp", async (context) => {
    context.header("Cache-Control", "no-store");
    // Cloudflare always sets CF-Connecting-IP; self-hosted proxies must overwrite it.
    // Its absence is a deployment fault, so refuse rather than share an "unknown"
    // bucket that one noisy client could exhaust for everybody else.
    const bucket = clientKey(context);
    if (!bucket)
      return context.json({ error: "client_address_unavailable" }, 503);
    // Throttle BEFORE D1, including unknown but syntactically valid keys. Never key by
    // attacker-controlled bearer: rotating unknown keys must not bypass this budget.
    if (!(await context.env.CLIENT_LIMITER.limit({ key: bucket })).success)
      return limited(context);
    const authorization = context.req.header("Authorization");
    const key = apiKey(authorization);
    const token = key || !oauth ? undefined : accessToken(authorization);
    if (!key && !token) return unauthorized(context, bucket);
    const repo = repositories(context.env.DB, dependencies.scope);
    let agent: Awaited<ReturnType<typeof repo.agents.get>>;
    if (key) agent = await repo.agents.authenticate(await hashApiKey(key));
    else if (oauth && token) {
      const result = await oauth.authenticate(
        token,
        oauthBindings(context.env),
      );
      if (typeof result === "string")
        return unauthorized(context, bucket, result);
      agent = await repo.agents.get(result.agentId);
    }
    if (!agent || agent.revokedAt !== null)
      return unauthorized(context, bucket, token ? "invalid_token" : undefined);
    if (
      !(
        await context.env.AGENT_LIMITER.limit({
          key: `${dependencies.scope.workspaceId}:${agent.id}`,
        })
      ).success
    )
      return limited(context);
    let rpc:
      | {
          method?: unknown;
          id?: unknown;
          params?: {
            name?: unknown;
            notifications?: { toolsListChanged?: unknown };
          };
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
    if (dependencies.toolLimits && rpc?.method === "tools/call") {
      const name = rpc.params?.name;
      if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name))
        return context.json({ error: "invalid_request" }, 400);
      if (!context.env.TOOL_LIMITER)
        return context.json({ error: "limiter_unavailable" }, 503);
      if (
        !(
          await context.env.TOOL_LIMITER.limit({
            key: `${dependencies.scope.workspaceId}:${agent.id}:${name}`,
          })
        ).success
      )
        return limited(context);
    }
    if (registry && !context.env.REGISTRY)
      return context.json({ error: "registry_unavailable" }, 503);
    if (
      registry &&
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
        rules: await repo.profiles.forAgent(agent.id),
        repo,
        request: context.req.raw,
        registry: context.env.REGISTRY,
        approvals: context.env.APPROVALS,
        connectors: context.env.CONNECTORS,
        events: context.env.EVENTS,
        spans: [],
      },
      () =>
        handler(
          context.req.raw,
          context.env,
          context.executionCtx as Parameters<typeof handler>[2],
        ),
    );
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  });
  return app;
}
