import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { isRisk, type RegistryCore } from "@toolyard/core";
import {
  LIMITS,
  repositories,
  type Server,
  sameOrigin,
  workspaceScope,
} from "@toolyard/db";
import {
  DownstreamError,
  DownstreamOAuthError,
  type PinnedEgress,
  publicTool,
  type WatchableDownstream,
} from "@toolyard/proxy";
import {
  auditHash,
  eventPayload,
  GENESIS,
  validEvent,
} from "@toolyard/telemetry";
import type { Keyring } from "@toolyard/vault";
import { manageAgents } from "./agents";
import {
  connectServer,
  credentialStatus,
  sealCredential,
  staticCredential,
} from "./credentials";
import { connectRequest, DownstreamOAuth } from "./downstream-oauth";

export interface RegistryBindings {
  DB: D1Database;
  REGISTRY: DurableObjectNamespace;
  CONNECTORS?: DurableObjectNamespace;
  MAINTENANCE_WORKSPACES?: string;
}
export interface RegistryRuntime {
  readonly core: RegistryCore;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  /** The gateway's public origin. Needed to connect servers that use OAuth. */
  readonly publicOrigin?: string;
}
/** Raised for malformed admin input; mapped to 400 rather than 503. */
class InvalidRequest extends Error {}
const FINGERPRINT = /^[a-f0-9]{64}$/;
/** Revoked agents, with their key audit trail, are kept this long for review. */
export const REVOKED_AGENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Rows removed per maintenance run; a larger backlog drains over later runs. */
const REVOKED_AGENT_PURGE_BATCH = 100;
/** Outlives the 30-second downstream deadline, so a lapsed lease has no live call. */
const LEASE_MS = 35_000;
interface Lease {
  readonly id: string;
  readonly agentId: string;
  readonly expiresAt: number;
}
interface Listener {
  readonly controller: ReadableStreamDefaultController<Uint8Array>;
  readonly agent: string;
  readonly subscription: string | number | undefined;
  readonly timer: ReturnType<typeof setTimeout>;
}
/** One named object per workspace is the sole registry writer and deployment-wide
 * fan-out point. HTTP callers cannot reach it without the gateway auth boundary.
 * No naming/fingerprint implementation or secret binding is shipped here.
 */
export class RegistryCoordinator {
  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: RegistryBindings,
  ) {}
  /** Stream caps: per workspace, and per agent so one agent can't take them all. */
  protected readonly maxStreams: number = 128;
  protected readonly maxStreamsPerAgent: number = 4;
  /** Changes inside this window reach each listener as one list_changed frame. */
  protected readonly publishDelayMs: number = 250;
  /** Upstream list_changed notices for one server start at most one sync per
   * interval: the first runs at once, any others in the window fold into one
   * trailing sync, so a noisy upstream cannot drive a full resync per notice.
   */
  protected readonly resyncIntervalMs: number = 2000;
  private queue: Promise<unknown> = Promise.resolve();
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<Listener>();
  private disposed = false;
  private readonly watches = new Map<string, AbortController>();
  private readonly watchRetries = new Map<
    string,
    { attempts: number; at: number }
  >();
  private readonly resyncs = new Map<
    string,
    { last: number; timer: ReturnType<typeof setTimeout> | undefined }
  >();
  protected runtime(): RegistryRuntime {
    throw new Error("Owner composition required");
  }
  private scope() {
    if (!this.ctx.id.name) throw new Error("Named workspace object required");
    return workspaceScope(this.ctx.id.name);
  }
  private repo() {
    return repositories(this.env.DB, this.scope());
  }
  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => {});
    return result;
  }
  private frame(method: string, subscription?: string | number): Uint8Array {
    return new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method, ...(subscription !== undefined ? { params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscription }, ...(method === "notifications/subscriptions/acknowledged" ? { notifications: { toolsListChanged: true } } : {}) } } : {}) })}\n\n`,
    );
  }
  private close(listener: Listener) {
    this.listeners.delete(listener);
    clearTimeout(listener.timer);
    try {
      listener.controller.close();
    } catch {
      /* Disconnected consumer. */
    }
  }
  /** The consumer went away: discard its undelivered frames at once. close() would
   * keep them queued for a reader that will never come back.
   */
  private abandon(listener: Listener) {
    this.listeners.delete(listener);
    clearTimeout(listener.timer);
    try {
      listener.controller.error(new Error("stream_disconnected"));
    } catch {
      /* Already closed. */
    }
  }
  /** Coalesces bursts (bulk approvals, resyncs) into one invalidation per window. */
  private publish() {
    if (this.publishTimer !== undefined) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      this.ctx.waitUntil(this.deliver());
    }, this.publishDelayMs);
  }
  private async deliver() {
    // Notifications contain no names or definitions. Each agent refetches through
    // its current policy; revoked agents' streams are closed before delivery.
    const listeners = [...this.listeners];
    let active: Set<string> | undefined;
    try {
      active = await this.repo().agents.active(
        listeners.map((listener) => listener.agent),
      );
    } catch (error) {
      // Fail safe: a failed revocation check must not silently drop every
      // stream. The frame carries no tool data and each refetch re-authenticates,
      // so a revoked agent learns nothing; its stream closes on the next check.
      console.error(
        JSON.stringify({
          event: "registry.fanout.revocation_check_failed",
          listeners: listeners.length,
          error: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
    for (const listener of listeners) {
      // A consumer that has not drained its backlog is closed, not buffered.
      if (
        (active !== undefined && !active.has(listener.agent)) ||
        (listener.controller.desiredSize ?? 0) <= 0
      ) {
        this.close(listener);
        continue;
      }
      try {
        listener.controller.enqueue(
          this.frame("notifications/tools/list_changed", listener.subscription),
        );
      } catch {
        this.close(listener);
      }
    }
  }
  /** Drops everything held for revoked agents: streams still open here (for
   * example after a revocation that failed between D1 and the disconnect) and
   * rows past their retention. Failures are logged and retried next run, since
   * cleanup must never stop the upstream health probes it runs beside.
   */
  private async cleanRevokedAgents(): Promise<void> {
    const repo = this.repo();
    try {
      const listening = [...this.listeners];
      const active = await repo.agents.active(
        listening.map((listener) => listener.agent),
      );
      for (const listener of listening)
        if (!active.has(listener.agent)) this.close(listener);
      await repo.agents.purgeRevoked(
        Date.now() - REVOKED_AGENT_RETENTION_MS,
        REVOKED_AGENT_PURGE_BATCH,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "registry.agents.cleanup_failed",
          error: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }
  private downstreamOAuth: DownstreamOAuth | undefined;
  /** One instance for the object's lifetime: it holds the refreshes in flight. */
  private oauth(): DownstreamOAuth {
    const { keyring, egress, publicOrigin } = this.runtime();
    if (!publicOrigin) throw new Error("public_origin_required");
    this.downstreamOAuth ??= new DownstreamOAuth({
      storage: this.ctx.storage,
      workspaceId: this.scope().workspaceId,
      repo: () => this.repo(),
      keyring,
      egress,
      publicOrigin,
      serialize: (action) => this.serialize(action),
    });
    return this.downstreamOAuth;
  }
  /** Call slots, counted across every isolate. These run outside the write queue, where
   * a sync can wait on a slow server: one such server must not stall calls to others.
   * The storage transaction alone keeps the count exact.
   */
  private async leaseRoute(
    request: Request,
    segments: readonly string[],
    headers: HeadersInit,
  ): Promise<Response | undefined> {
    if (segments[0] !== "leases" || request.method !== "POST") return undefined;
    const reply = (body: object, status = 200) =>
      Response.json(body, { status, headers });
    const body = (await json(request)) as {
      serverId?: unknown;
      agentId?: unknown;
      release?: unknown;
    };
    const valid = (value: unknown): value is string =>
      typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
    const { serverId, agentId, release } = body;
    if (!valid(serverId)) throw new InvalidRequest();
    const key = `leases:${serverId}`;
    const update = <T>(change: (active: Lease[]) => [Lease[], T]) =>
      this.ctx.storage.transaction(async (tx) => {
        const now = Date.now();
        const active = ((await tx.get<Lease[]>(key)) ?? []).filter(
          (item) => item.expiresAt > now,
        );
        const [next, result] = change(active);
        if (next.length) await tx.put(key, next);
        else await tx.delete(key);
        return result;
      });
    if (release !== undefined) {
      if (!valid(release)) throw new InvalidRequest();
      await update((active) => [
        active.filter((item) => item.id !== release),
        undefined,
      ]);
      return reply({ released: true });
    }
    if (!valid(agentId)) throw new InvalidRequest();
    if (!(await this.repo().servers.get(serverId))?.enabled)
      return reply({ error: "server_unavailable" }, 404);
    const id = crypto.randomUUID();
    const refused = await update<string | undefined>((active) => {
      if (active.length >= LIMITS.callsPerServer)
        return [active, "server_busy"];
      if (
        active.filter((item) => item.agentId === agentId).length >=
        LIMITS.callsPerServerPerAgent
      )
        return [active, "agent_busy"];
      return [
        [...active, { id, agentId, expiresAt: Date.now() + LEASE_MS }],
        undefined,
      ];
    });
    return refused ? reply({ error: refused }, 429) : reply({ id });
  }
  /** OAuth steps wait on other people's servers, so they run outside the write queue
   * and never hold up an approval or a revocation.
   */
  private async oauthRoute(
    request: Request,
    segments: readonly string[],
    headers: HeadersInit,
  ): Promise<Response | undefined> {
    if (request.method !== "POST") return undefined;
    const reply = (body: object, status = 200) =>
      Response.json(body, { status, headers });
    if (segments[0] === "oauth" && segments[1] === "callback") {
      const body = (await json(request)) as Record<string, unknown> | null;
      const text = (value: unknown) =>
        typeof value === "string" && value.length <= 4096 ? value : undefined;
      const state = text(body?.["state"]);
      if (!state) throw new InvalidRequest();
      const outcome = await this.oauth().finish({
        state,
        code: text(body?.["code"]),
        iss: text(body?.["iss"]),
      });
      console.info(
        JSON.stringify({ event: "oauth.downstream.callback", outcome }),
      );
      return reply({ outcome }, outcome === "connected" ? 200 : 409);
    }
    if (segments[0] !== "servers" || !segments[1] || segments[2] !== "oauth")
      return undefined;
    const server = await this.repo().servers.get(segments[1]);
    if (server?.authKind !== "oauth" || !server.url)
      return reply({ error: "not_found" }, 404);
    if (segments[3] === "connect") {
      const input = connectRequest(await json(request));
      if (!input) throw new InvalidRequest();
      try {
        return reply(
          await this.oauth().begin({ ...server, url: server.url }, input),
        );
      } catch (error) {
        if (error instanceof DownstreamOAuthError)
          return reply({ error: error.code }, 502);
        throw error;
      }
    }
    if (segments[3] === "refresh") {
      const body = (await json(request)) as { seen?: unknown } | null;
      if (typeof body?.seen !== "number") throw new InvalidRequest();
      return reply({
        refreshed: await this.oauth().refresh(server.id, body.seen),
      });
    }
    return undefined;
  }
  private async connect<T>(
    server: Server,
    action: (remote: WatchableDownstream) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const { keyring, egress } = this.runtime();
    return connectServer(
      server.id,
      {
        repo: this.repo(),
        workspaceId: this.scope().workspaceId,
        keyring,
        egress,
        signal,
        ...(this.env.CONNECTORS ? { connectors: this.env.CONNECTORS } : {}),
        refresh: (id, seen) => this.oauth().refresh(id, seen),
      },
      ({ remote }) => action(remote),
    );
  }
  private async sync(server: Server) {
    const repo = this.repo();
    const fresh = await repo.servers.get(server.id);
    if (!fresh) throw new Error("not_found");
    server = fresh;
    const health = await repo.catalog.health(server.id);
    if (health && health.openUntil > Date.now())
      throw new Error("circuit_open");
    const before = await repo.catalog.list(server.id);
    try {
      const tools = await this.connect(
        server,
        (remote) => remote.list(),
        AbortSignal.timeout(5000),
      );
      const definitions = await Promise.all(
        tools.map(async (tool) => {
          const definition = publicTool(tool);
          const fingerprint = await this.runtime().core.fingerprint(definition);
          if (!FINGERPRINT.test(fingerprint))
            throw new Error("invalid_fingerprint");
          return {
            name: tool.name,
            fingerprint,
            definition: JSON.stringify(definition),
          };
        }),
      );
      await repo.catalog.sync(server.id, definitions, Date.now());
      const after = await repo.catalog.list(server.id);
      // Quarantining/removing an approved definition must also invalidate old lists.
      if (
        health?.status === "down" ||
        before.some(
          (old) =>
            old.approvedFingerprint &&
            !after.some(
              (next) =>
                next.name === old.name &&
                next.approvedFingerprint === old.approvedFingerprint,
            ),
        )
      )
        this.publish();
      return after;
    } catch (error) {
      // Only upstream transport/protocol failures count toward marking a server
      // down. Local faults (credentials, vault, fingerprinting, quotas, D1) are
      // not the server's health and must not open its circuit.
      if (error instanceof DownstreamError) {
        await repo.catalog.failure(server.id, Date.now());
        if ((await repo.catalog.health(server.id))?.status === "down")
          this.publish();
      }
      throw new Error("sync_failed");
    }
  }
  private startWatch(server: Server) {
    if (this.disposed) return;
    if (
      this.watches.has(server.id) ||
      (this.watchRetries.get(server.id)?.at ?? 0) > Date.now()
    )
      return;
    let failed = false;
    const controller = new AbortController();
    this.watches.set(server.id, controller);
    this.ctx.waitUntil(
      this.connect(
        server,
        (remote) =>
          remote.watch(async () => {
            this.requestResync(server);
          }),
        AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]),
      )
        .catch(() => {
          failed = true;
        })
        .finally(async () => {
          this.watches.delete(server.id);
          const attempts = failed
            ? Math.min(6, (this.watchRetries.get(server.id)?.attempts ?? 0) + 1)
            : 0;
          const at =
            Date.now() + (failed ? Math.min(60000, 1000 * 2 ** attempts) : 1);
          this.watchRetries.set(server.id, { attempts, at });
          await this.ctx.storage.setAlarm(at);
        }),
    );
  }
  private requestResync(server: Server) {
    const state = this.resyncs.get(server.id) ?? {
      last: Number.NEGATIVE_INFINITY,
      timer: undefined,
    };
    this.resyncs.set(server.id, state);
    if (state.timer !== undefined) return;
    state.timer = setTimeout(
      () => {
        state.timer = undefined;
        state.last = Date.now();
        // sync() re-reads the server and records upstream health itself.
        this.ctx.waitUntil(
          this.serialize(() => this.sync(server)).catch(() => {}),
        );
      },
      Math.max(0, state.last + this.resyncIntervalMs - Date.now()),
    );
  }
  /** Subclasses may expose this only through a trusted internal demo binding. */
  protected async resetEphemeralState(): Promise<void> {
    this.disposed = true;
    await this.serialize(async () => {
      for (const controller of this.watches.values()) controller.abort();
      this.watches.clear();
      for (const state of this.resyncs.values())
        if (state.timer) clearTimeout(state.timer);
      this.resyncs.clear();
      for (const listener of [...this.listeners]) this.close(listener);
      if (this.publishTimer) clearTimeout(this.publishTimer);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }
  async alarm(): Promise<void> {
    if (this.disposed) return;
    await this.serialize(async () => {
      for (const server of await this.repo().servers.list())
        if (server.enabled) {
          const health = await this.repo().catalog.health(server.id);
          if (!health || health.openUntil <= Date.now())
            this.startWatch(server);
        }
    });
    await this.ctx.storage.setAlarm(Date.now() + 30_000);
  }
  async fetch(request: Request): Promise<Response> {
    const headers = { "Cache-Control": "no-store" };
    try {
      this.runtime();
      const url = new URL(request.url);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeURIComponent);
      if (segments[0] === "listen" && request.method === "POST") {
        const body = (await request.json()) as {
          agent: string;
          subscription?: string | number;
        };
        const agent = await this.repo().agents.get(body.agent);
        if (!agent || agent.revokedAt !== null)
          return new Response(null, { status: 401, headers });
        if (
          this.listeners.size >= this.maxStreams ||
          [...this.listeners].filter((item) => item.agent === agent.id)
            .length >= this.maxStreamsPerAgent
        )
          return new Response(null, { status: 429, headers });
        let listener: Listener;
        const stream = new ReadableStream<Uint8Array>(
          {
            start: (controller) => {
              listener = {
                controller,
                agent: agent.id,
                subscription: body.subscription,
                timer: setTimeout(() => this.close(listener), 60_000),
              };
              this.listeners.add(listener);
              if (body.subscription !== undefined)
                controller.enqueue(
                  this.frame(
                    "notifications/subscriptions/acknowledged",
                    body.subscription,
                  ),
                );
              else
                controller.enqueue(
                  new TextEncoder().encode(
                    ": connected; refetch tools on reconnect\n\n",
                  ),
                );
            },
            cancel: () => this.close(listener),
          },
          { highWaterMark: 16 },
        );
        request.signal.addEventListener("abort", () => this.abandon(listener), {
          once: true,
        });
        return new Response(stream, {
          headers: { ...headers, "Content-Type": "text/event-stream" },
        });
      }
      const oauth = await this.oauthRoute(request, segments, headers);
      if (oauth) return oauth;
      const lease = await this.leaseRoute(request, segments, headers);
      if (lease) return lease;
      return await this.serialize(async () => {
        const repo = this.repo();
        if (segments[0] === "devices") {
          if (request.method === "GET" && !segments[1])
            return Response.json(await repo.devices.list(), { headers });
          if (request.method === "POST" && !segments[1]) {
            const body = (await json(request)) as { name?: unknown };
            if (
              typeof body.name !== "string" ||
              !body.name.trim() ||
              body.name.length > 128
            )
              throw new InvalidRequest();
            if ((await repo.devices.list()).length >= 64)
              return Response.json(
                { error: "device_limit" },
                { status: 409, headers },
              );
            const id = crypto.randomUUID();
            const token = `tyd_${btoa(
              String.fromCharCode(
                ...crypto.getRandomValues(new Uint8Array(32)),
              ),
            )
              .replaceAll("+", "-")
              .replaceAll("/", "_")
              .replaceAll("=", "")}`;
            await repo.devices.create(
              id,
              body.name,
              await import("./keys").then((m) => m.hashApiKey(token)),
            );
            return Response.json({ id, token }, { status: 201, headers });
          }
          if (
            request.method === "POST" &&
            segments[1] &&
            segments[2] === "revoke"
          ) {
            const device = await repo.devices.get(segments[1]);
            if (!device) return new Response(null, { status: 404 });
            await repo.devices.revoke(device.id);
            if (this.env.CONNECTORS)
              await this.env.CONNECTORS.get(
                this.env.CONNECTORS.idFromName(
                  `${this.scope().workspaceId}:${device.id}`,
                ),
              ).fetch("https://connector.internal/disconnect", {
                method: "POST",
              });
            return Response.json({ revoked: true }, { headers });
          }
        }
        if (segments[0] === "events" && request.method === "POST") {
          const event = await json(request);
          if (!validEvent(event)) throw new InvalidRequest();
          const payload = eventPayload(event);
          const existing = await repo.audit.get(event.id);
          if (existing)
            return Response.json(
              { stored: existing.payload === payload },
              { status: existing.payload === payload ? 200 : 409, headers },
            );
          const head = await repo.audit.head();
          const sequence = (head?.sequence ?? 0) + 1;
          const previousHash = head?.hash ?? GENESIS;
          const stored = await repo.audit.append({
            sequence,
            id: event.id,
            payload,
            previousHash,
            hash: auditHash(
              this.scope().workspaceId,
              sequence,
              payload,
              previousHash,
            ),
          });
          if (!stored) throw new Error("Journal writer conflict");
          return Response.json({ stored: true }, { headers });
        }
        if (segments[0] === "health" && request.method === "GET")
          return Response.json(await repo.catalog.healthAll(), { headers });
        if (segments[0] === "audit" && request.method === "GET") {
          const after = Number(
            new URL(request.url).searchParams.get("after") ?? "0",
          );
          if (!Number.isSafeInteger(after) || after < 0)
            throw new InvalidRequest();
          const rows = await repo.audit.list(after);
          return Response.json(
            { rows, next: rows.length === 100 ? rows.at(-1)?.sequence : null },
            { headers },
          );
        }
        const managed = await manageAgents(request, repo, {
          publish: () => this.publish(),
          disconnect: (agent) => this.disconnect(agent),
        });
        if (managed) return managed;
        const id = segments[1];
        if (request.method === "GET" && segments[0] === "servers" && !id) {
          const [servers, fields] = await Promise.all([
            repo.servers.list(),
            repo.secrets.fields(),
          ]);
          const now = Date.now();
          return Response.json(
            servers.map((server) => ({
              ...server,
              credential: credentialStatus(
                server,
                fields.filter((field) => field.serverId === server.id),
                now,
              ),
            })),
            { headers },
          );
        }
        if (request.method === "GET" && segments[0] === "tools")
          return Response.json(await repo.catalog.list(), { headers });
        if (request.method === "POST" && segments[0] === "servers" && !id) {
          const body = (await json(request)) as Parameters<
            typeof repo.servers.create
          >[0];
          if (
            !body ||
            typeof body.id !== "string" ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(body.id) ||
            typeof body.slug !== "string" ||
            !/^[a-z][a-z0-9_-]{0,47}$/.test(body.slug) ||
            typeof body.displayName !== "string" ||
            !body.displayName.trim() ||
            body.displayName.length > 128 ||
            !["http", "connector"].includes(body.transport) ||
            (body.transport === "connector" &&
              (body.authKind !== "none" ||
                typeof body.connectorId !== "string" ||
                !/^[a-zA-Z0-9_-]{1,128}$/.test(body.connectorId) ||
                body.url != null)) ||
            !["none", "bearer", "header", "oauth"].includes(body.authKind) ||
            (body.authKind === "oauth" && !this.runtime().publicOrigin) ||
            (body.transport === "http" && typeof body.url !== "string") ||
            (body.enabled !== undefined && typeof body.enabled !== "boolean")
          )
            return Response.json(
              { error: "invalid_server" },
              { status: 400, headers },
            );
          if ((await repo.servers.list()).length >= 64)
            return Response.json(
              { error: "server_limit" },
              { status: 409, headers },
            );
          // Devices are revoked through this same queue, so the check can't go stale.
          if (body.transport === "connector") {
            const device = await repo.devices.get(body.connectorId ?? "");
            if (!device || device.revokedAt !== null)
              return Response.json(
                { error: "unknown_device" },
                { status: 400, headers },
              );
          }
          // Explicit fields only; no workspace or secret can be supplied by a caller.
          await repo.servers.create({
            id: body.id,
            slug: body.slug,
            displayName: body.displayName,
            transport: body.transport,
            url: body.url ?? null,
            connectorId: body.connectorId ?? null,
            authKind: body.authKind,
            enabled: body.enabled ?? false,
            createdAt: Date.now(),
          });
          return Response.json({ created: true }, { status: 201, headers });
        }
        if (segments[0] === "servers" && id) {
          const server = await repo.servers.get(id);
          if (!server) return new Response(null, { status: 404, headers });
          if (request.method === "PATCH" && segments.length === 2) {
            const body = (await json(request)) as {
              displayName?: string;
              url?: string;
              enabled?: boolean;
            };
            if (
              !body ||
              (body.enabled !== undefined &&
                typeof body.enabled !== "boolean") ||
              (body.url !== undefined && typeof body.url !== "string") ||
              (body.displayName !== undefined &&
                (typeof body.displayName !== "string" ||
                  !body.displayName.trim() ||
                  body.displayName.length > 128))
            )
              return Response.json(
                { error: "invalid_server" },
                { status: 400, headers },
              );
            // An endpoint change clears the catalog and health in the same batch,
            // and a change of origin also deletes the stored credential, which
            // must be re-entered for the new host (see servers.update).
            const updated = await repo.servers.update(id, {
              ...(body.displayName !== undefined
                ? { displayName: body.displayName }
                : {}),
              ...(body.url !== undefined ? { url: body.url } : {}),
              ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
            });
            // A lost compare-and-swap means a concurrent write moved the
            // endpoint after it was read; nothing changed, so the caller re-reads.
            if (!updated)
              return Response.json(
                { error: "conflict", updated: false },
                { status: 409, headers },
              );
            this.stopWatch(id);
            this.publish();
            return Response.json(
              {
                updated,
                credentialCleared:
                  body.url !== undefined && !sameOrigin(server.url, body.url),
              },
              { headers },
            );
          }
          if (segments[2] === "credential" && segments.length === 3) {
            if (request.method === "PUT") {
              const credential = staticCredential(
                server.authKind,
                await json(request),
              );
              if (!credential)
                return Response.json(
                  { error: "invalid_credential" },
                  { status: 400, headers },
                );
              // Writes are serialized here, so the server read above is still the
              // endpoint this credential is being stored for.
              await repo.secrets.replace(
                id,
                [
                  await sealCredential(
                    this.runtime().keyring,
                    this.scope().workspaceId,
                    id,
                    credential,
                  ),
                ],
                Date.now(),
              );
              this.stopWatch(id);
              return Response.json({ stored: true }, { headers });
            }
            if (request.method === "DELETE") {
              await (server.authKind === "oauth"
                ? repo.oauth.remove(id)
                : repo.secrets.replace(id, [], Date.now()));
              // A watch already open would otherwise keep using the old one.
              this.stopWatch(id);
              return new Response(null, { status: 204, headers });
            }
          }
          if (request.method === "DELETE" && segments.length === 2) {
            this.stopWatch(id);
            await repo.servers.remove(id);
            this.publish();
            return new Response(null, { status: 204, headers });
          }
          if (request.method === "POST" && segments[2] === "sync") {
            const tools = await this.sync(server);
            this.startWatch(server);
            return Response.json(tools, { headers });
          }
          if (request.method === "POST" && segments[2] === "approve") {
            const body = (await json(request)) as {
              name?: unknown;
              fingerprint?: unknown;
            } | null;
            if (
              typeof body?.name !== "string" ||
              typeof body.fingerprint !== "string" ||
              !FINGERPRINT.test(body.fingerprint)
            )
              throw new InvalidRequest();
            const approved = await repo.catalog.approve(
              id,
              body.name,
              body.fingerprint,
            );
            if (approved) this.publish();
            return Response.json(
              { approved },
              { status: approved ? 200 : 409, headers },
            );
          }
          if (request.method === "POST" && segments[2] === "risk") {
            const body = (await json(request)) as {
              name?: unknown;
              risk?: unknown;
            } | null;
            if (
              typeof body?.name !== "string" ||
              (body.risk !== null && !isRisk(body.risk))
            )
              throw new InvalidRequest();
            // Risk feeds policy, so agents may gain or lose the tool.
            const updated = await repo.catalog.setRisk(
              id,
              body.name,
              body.risk,
            );
            if (updated) {
              console.info(
                JSON.stringify({
                  event: "registry.tool.risk_changed",
                  workspaceId: this.scope().workspaceId,
                  serverId: id,
                  tool: body.name,
                  risk: body.risk,
                }),
              );
              this.publish();
            }
            return Response.json(
              { updated },
              { status: updated ? 200 : 404, headers },
            );
          }
        }
        if (segments[0] === "health" && request.method === "POST") {
          await this.cleanRevokedAgents();
          for (const server of await repo.servers.list())
            if (server.enabled) {
              try {
                await this.sync(server);
                this.startWatch(server);
              } catch {
                /* Health already recorded; continue other servers. */
              }
            }
          return Response.json({ checked: true }, { headers });
        }
        return new Response(null, { status: 404, headers });
      });
    } catch (error) {
      // Malformed JSON, %-encoding or fields are the caller's fault, not ours.
      if (error instanceof InvalidRequest || error instanceof URIError)
        return Response.json(
          { error: "invalid_request" },
          { status: 400, headers },
        );
      return Response.json(
        { error: "registry_unavailable" },
        { status: 503, headers },
      );
    }
  }
  private disconnect(agent: string) {
    for (const listener of this.listeners)
      if (listener.agent === agent) this.close(listener);
  }
  private stopWatch(id: string) {
    this.watches.get(id)?.abort();
    this.watchRetries.delete(id);
    clearTimeout(this.resyncs.get(id)?.timer);
    this.resyncs.delete(id);
  }
}
async function json(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new InvalidRequest();
  }
}
/** Probes every listed workspace, even when some fail, then reports failures. */
export async function maintainRegistry(env: RegistryBindings): Promise<void> {
  const results = await Promise.allSettled(
    (env.MAINTENANCE_WORKSPACES ?? "")
      .split(",")
      .filter(Boolean)
      .map(async (workspace) => {
        const scope = workspaceScope(workspace);
        const response = await env.REGISTRY.get(
          env.REGISTRY.idFromName(scope.workspaceId),
        ).fetch("https://registry/health", { method: "POST" });
        if (!response.ok) throw new Error(`Registry maintenance ${workspace}`);
      }),
  );
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length)
    throw new AggregateError(
      failed.map((result) => result.reason),
      `Registry maintenance failed for ${failed.length} workspace(s)`,
    );
}

/** Normalize Workers' published types at the standard Fetch API boundary. */
export async function registryRequest(
  namespace: DurableObjectNamespace,
  workspace: string,
  path: string,
  method: string,
  body?: string,
): Promise<Response> {
  const response = await namespace
    .get(namespace.idFromName(workspace))
    .fetch(`https://registry${path}`, {
      method,
      ...(body !== undefined ? { body } : {}),
    });
  return new Response(response.body as unknown as ReadableStream<Uint8Array>, {
    status: response.status,
    headers: Object.fromEntries(response.headers),
  });
}
