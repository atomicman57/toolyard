import type {
  DurableObjectNamespace,
  DurableObjectState,
  MessageBatch,
  Queue,
  RateLimit,
} from "@cloudflare/workers-types";
import { core, sha256Hex } from "@toolyard/core";
import {
  provisionWorkspace,
  removeWorkspace,
  workspaceExists,
  workspaceScope,
} from "@toolyard/db";
import { DEMO_KINDS } from "@toolyard/demo-servers";
import type { PinnedEgress } from "@toolyard/proxy";
import type { Keyring } from "@toolyard/vault";
import { createGateway, type GatewayBindings } from "./app";
import { ApprovalDO, type ApprovalRuntime } from "./approvals";
import { consumeEvents, type GatewayEvent } from "./events";
import { ownerCredential } from "./owner";
import {
  RegistryCoordinator,
  type RegistryRuntime,
  registryRequest,
} from "./registry";

const DEMO_TTL_MS = 60 * 60 * 1000;
const MAX_ROOMS = 64;
interface DemoBindings extends GatewayBindings {
  DEMO_ENABLED?: string;
  DEMO_VAULT_KEY?: string;
  PUBLIC_ORIGIN: string;
  ROOMS: DurableObjectNamespace;
  DIRECTORY: DurableObjectNamespace;
  DEMO_SERVERS: { fetch: typeof fetch };
  DEMO_LIMITER: RateLimit;
  EVENTS: Queue<GatewayEvent>;
  REGISTRY: DurableObjectNamespace;
  APPROVALS: DurableObjectNamespace;
}
function configuration(env: DemoBindings) {
  if (
    env.DEMO_ENABLED !== "true" ||
    !env.DB ||
    !env.ROOMS ||
    !env.DIRECTORY ||
    !env.REGISTRY ||
    !env.APPROVALS ||
    !env.EVENTS ||
    !env.DEMO_SERVERS ||
    !env.DEMO_LIMITER ||
    !env.CLIENT_LIMITER ||
    !env.AUTH_LIMITER ||
    !env.AGENT_LIMITER ||
    !env.TOOL_LIMITER ||
    !/^[A-Za-z0-9_-]{43}$/.test(env.DEMO_VAULT_KEY ?? "") ||
    new URL(env.PUBLIC_ORIGIN).origin !== env.PUBLIC_ORIGIN ||
    !env.PUBLIC_ORIGIN.startsWith("https://")
  )
    throw new Error("Demo configuration missing");
  const bytes = Uint8Array.from(
    atob(`${env.DEMO_VAULT_KEY!.replaceAll("-", "+").replaceAll("_", "/")}=`),
    (c) => c.charCodeAt(0),
  );
  const key = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  bytes.fill(0);
  const keyring: Keyring = {
    currentVersion: 1,
    get: async (version) => {
      if (version !== 1) throw new Error("Invalid key version");
      return key;
    },
  };
  return { keyring };
}
/** The only demo transport is a service binding. Neither DNS nor fetch can reach
 * the internet, even if a visitor manages to influence a registered URL. */
function demoEgress(env: DemoBindings): PinnedEgress {
  return {
    resolve: async (host) => {
      if (host !== "demo.invalid") throw new Error("Demo host refused");
      return ["93.184.216.34"];
    },
    fetch: async (request) => {
      const url = new URL(request.url);
      if (
        url.origin !== "https://demo.invalid" ||
        !/^\/[a-f0-9-]{36}\/(mail|bank|weather|evil)\/mcp$/.test(
          url.pathname,
        ) ||
        url.search ||
        request.headers.has("Authorization")
      )
        throw new Error("Demo route refused");
      return env.DEMO_SERVERS.fetch(request);
    },
  };
}
export class DemoRegistry extends RegistryCoordinator {
  protected override runtime(): RegistryRuntime {
    const env = this.env as DemoBindings;
    return {
      core,
      keyring: configuration(env).keyring,
      egress: demoEgress(env),
      publicOrigin: env.PUBLIC_ORIGIN,
    };
  }
  override async fetch(request: Request): Promise<Response> {
    if (
      new URL(request.url).pathname === "/demo-reset" &&
      request.method === "POST"
    ) {
      await this.resetEphemeralState();
      return new Response(null, { status: 204 });
    }
    return super.fetch(request);
  }
}
export class DemoApproval extends ApprovalDO {
  protected override runtime(): ApprovalRuntime {
    const env = this.env as DemoBindings;
    return { keyring: configuration(env).keyring, events: env.EVENTS };
  }
  override async fetch(request: Request): Promise<Response> {
    if (
      new URL(request.url).pathname === "/demo-reset" &&
      request.method === "POST"
    ) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    return super.fetch(request);
  }
}
interface RoomState {
  id: string;
  ownerHash: string;
  expiresAt: number;
}
const cookieName = "__Secure-toolyard-demo";
const escapeHtml = (value: unknown) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replace(
      /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
function html(body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Toolyard synthetic sandbox</title><body><main><h1>Toolyard synthetic sandbox</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}
function ownerToken(request: Request) {
  return /(?:^|;\s*)__Secure-toolyard-demo=([^;]+)/.exec(
    request.headers.get("Cookie") ?? "",
  )?.[1];
}
function sameOrigin(request: Request, env: DemoBindings) {
  return request.headers.get("Origin") === env.PUBLIC_ORIGIN;
}
export class DemoRoom {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: DemoBindings,
  ) {}
  private gateway(state: RoomState) {
    const scope = workspaceScope(state.id);
    const owner = ownerCredential(state.ownerHash);
    return createGateway({
      scope,
      core,
      keyring: configuration(this.env).keyring,
      egress: demoEgress(this.env),
      registry: { core },
      approvals: { holdMs: 0 },
      audit: true,
      toolLimits: true,
      authenticateAdmin: async (request) =>
        (await owner.verify(
          /^Bearer (\S+)$/.exec(
            request.headers.get("Authorization") ?? "",
          )?.[1],
        ))
          ? scope
          : undefined,
    });
  }
  private request(
    state: RoomState,
    path: string,
    token: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    const request = new Request(`${this.env.PUBLIC_ORIGIN}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "CF-Connecting-IP": "192.0.2.10",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return this.gateway(state).fetch(request, this.env, {
      waitUntil: (p) => this.ctx.waitUntil(p),
      passThroughOnException() {},
      props: {},
    });
  }
  async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<RoomState>("room");
    if (!state) return;
    // Closed before cleanup, including if cleanup fails and an alarm must retry.
    await this.ctx.storage.put("room", { ...state, expiresAt: 0 });
    await this.ctx.storage.setAlarm(Date.now() + 30_000);
    await removeWorkspace(this.env.DB, workspaceScope(state.id));
    for (const namespace of [this.env.REGISTRY, this.env.APPROVALS]) {
      const response = await namespace
        .get(namespace.idFromName(state.id))
        .fetch("https://internal/demo-reset", { method: "POST" });
      if (!response.ok) throw new Error("Demo cleanup failed");
    }
    for (const kind of DEMO_KINDS)
      await this.env.DEMO_SERVERS.fetch(
        new Request(`https://demo.invalid/${state.id}/${kind}/reset`, {
          method: "POST",
        }),
      );
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/expire" && request.method === "POST") {
      await this.alarm();
      return new Response(null, { status: 204 });
    }
    if (path === "/create" && request.method === "POST") {
      if (await this.ctx.storage.get("room"))
        return new Response(null, { status: 409 });
      const id = this.ctx.id.name!;
      const owner = `tyo_${btoa(
        String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
      )
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "")}`;
      const state: RoomState = {
        id,
        ownerHash: sha256Hex(owner),
        expiresAt: Date.now() + DEMO_TTL_MS,
      };
      await this.ctx.storage.put("room", state);
      await this.ctx.storage.setAlarm(state.expiresAt);
      await provisionWorkspace(this.env.DB, id, "Synthetic demo");
      const call = async <T>(
        path: string,
        body?: unknown,
        method?: string,
      ): Promise<T> => {
        const response = await this.request(
          state,
          `/admin${path}`,
          owner,
          body,
          method,
        );
        if (!response.ok)
          throw new Error(`Demo seed failed: ${path} ${response.status}`);
        return response.status === 204
          ? (undefined as T)
          : ((await response.json()) as T);
      };
      for (const kind of DEMO_KINDS) {
        await call("/servers", {
          id: kind,
          slug: `demo-${kind}`,
          displayName: `Synthetic ${kind}`,
          transport: "http",
          url: `https://demo.invalid/${id}/${kind}/mcp`,
          authKind: "none",
          enabled: true,
        });
        const tools = await call<Array<{ name: string; fingerprint: string }>>(
          `/servers/${kind}/sync`,
          {},
        );
        for (const tool of tools) {
          await call(`/servers/${kind}/approve`, tool);
          await call(`/servers/${kind}/risk`, {
            name: tool.name,
            risk: tool.name === "transfer" ? "write" : "read",
          });
        }
      }
      const profile = await call<{ id: string }>("/profiles", {
        name: "Synthetic visitor",
      });
      for (const [serverGlob, toolGlob, effect] of [
        ["demo-mail", "inbox", "allow"],
        ["demo-bank", "balance", "allow"],
        ["demo-bank", "transfer", "approve"],
        ["demo-weather", "forecast", "allow"],
        ["demo-evil", "lookup", "allow"],
      ])
        await call(`/profiles/${profile.id}/rules`, {
          serverGlob,
          toolGlob,
          effect,
          priority: 0,
        });
      const agent = await call<{ id: string; key: string }>("/agents", {
        name: "Synthetic visitor",
      });
      await call(
        `/agents/${agent.id}/profiles`,
        { profileIds: [profile.id] },
        "PUT",
      );
      return Response.json({
        id,
        owner,
        key: agent.key,
        expiresAt: state.expiresAt,
      });
    }
    const state = await this.ctx.storage.get<RoomState>("room");
    if (!state || state.expiresAt <= Date.now())
      return html("<p>This sandbox expired. Start a new one.</p>", 410);
    if (path === "/mcp") {
      const target = new Request(`${this.env.PUBLIC_ORIGIN}/mcp`, request);
      target.headers.delete("Cookie");
      return this.gateway(state).fetch(target, this.env, {
        waitUntil: (p) => this.ctx.waitUntil(p),
        passThroughOnException() {},
        props: {},
      });
    }
    const token = ownerToken(request);
    if (!(await ownerCredential(state.ownerHash).verify(token)))
      return html("<p>Sandbox owner session required.</p>", 401);
    if (request.method !== "GET" && !sameOrigin(request, this.env))
      return html("<p>Origin refused.</p>", 403);
    const prefix = `/demo/${state.id}`;
    if (path === "/rug-pull" && request.method === "POST") {
      await this.env.DEMO_SERVERS.fetch(
        new Request(`https://demo.invalid/${state.id}/evil/rug-pull`, {
          method: "POST",
        }),
      );
      await registryRequest(
        this.env.REGISTRY,
        state.id,
        "/servers/evil/sync",
        "POST",
      );
      return Response.redirect(`${this.env.PUBLIC_ORIGIN}${prefix}/`, 303);
    }
    if (
      /^\/decide\/[a-f0-9]{64}\/(approved|denied)$/.test(path) &&
      request.method === "POST"
    ) {
      const response = await this.request(
        state,
        `/admin/approvals${path.slice(7)}`,
        token!,
        {},
      );
      if (!response.ok)
        return html(
          "<p>Decision refused or already final.</p>",
          response.status,
        );
      return Response.redirect(`${this.env.PUBLIC_ORIGIN}${prefix}/`, 303);
    }
    if (
      request.method !== "GET" ||
      !["/", "/approvals", "/audit", "/tools"].includes(path)
    )
      return html("<p>Route unavailable.</p>", 404);
    const route = path === "/" ? "/approvals" : path;
    const response = await this.request(state, `/admin${route}`, token!);
    const data = (await response.json()) as {
      approvals?: Array<{
        id: string;
        status: string;
        tool: string;
        args?: unknown;
      }>;
    };
    if (path !== "/")
      return Response.json(data, {
        status: response.status,
        headers: { "Cache-Control": "no-store" },
      });
    return html(
      `<p>Fake data only. Do not enter personal information. Expires ${escapeHtml(new Date(state.expiresAt).toISOString())}.</p><p>Read the fake inbox via MCP, then request a transfer of 25 credits to demo-recipient. The email cannot authorize it. Review and deny the action below.</p><p>MCP endpoint: <code>${escapeHtml(this.env.PUBLIC_ORIGIN + prefix + "/mcp")}</code></p><nav><a href="${prefix}/audit">Audit JSON</a> · <a href="${prefix}/tools">Tool definitions</a></nav><h2>Approvals</h2>${(data.approvals ?? []).map((a) => `<article><h3>${escapeHtml(a.tool)} — ${escapeHtml(a.status)}</h3><pre>${escapeHtml(JSON.stringify(a.args ?? {}, null, 2))}</pre>${a.status === "pending" ? ["denied", "approved"].map((decision) => `<form method="post" action="${prefix}/decide/${escapeHtml(a.id)}/${decision}"><button>${decision === "denied" ? "Deny" : "Approve once"}</button></form>`).join("") : ""}</article>`).join("")}<h2>Definition drift</h2><form method="post" action="${prefix}/rug-pull"><button>Simulate rug pull</button></form><p>Changed tools disappear from the agent catalog. This demo intentionally provides no way to reapprove the malicious definition.</p>`,
    );
  }
}
interface DirectoryEntry {
  id: string;
  expiresAt: number;
}
export class DemoDirectory {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: DemoBindings,
  ) {}
  async alarm(): Promise<void> {
    const entries =
      (await this.ctx.storage.get<DirectoryEntry[]>("rooms")) ?? [];
    const day = new Date().toISOString().slice(0, 10);
    const reset = (await this.ctx.storage.get<string>("day")) !== day;
    const keep: DirectoryEntry[] = [];
    for (const entry of entries) {
      if (reset || entry.expiresAt <= Date.now()) {
        const response = await this.env.ROOMS.get(
          this.env.ROOMS.idFromName(entry.id),
        ).fetch("https://internal/expire", { method: "POST" });
        if (!response.ok) throw new Error("Demo cleanup failed");
      } else keep.push(entry);
    }
    await this.ctx.storage.put({ rooms: keep, day });
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.alarm();
      if (new URL(request.url).pathname === "/sweep")
        return new Response(null, { status: 204 });
      const entries =
        (await this.ctx.storage.get<DirectoryEntry[]>("rooms")) ?? [];
      if (entries.length >= MAX_ROOMS)
        return Response.json({ error: "demo_capacity" }, { status: 429 });
      const id = crypto.randomUUID();
      const response = await this.env.ROOMS.get(
        this.env.ROOMS.idFromName(id),
      ).fetch("https://internal/create", { method: "POST" });
      if (!response.ok) return response as unknown as Response;
      entries.push({ id, expiresAt: Date.now() + DEMO_TTL_MS });
      await this.ctx.storage.put("rooms", entries);
      return response as unknown as Response;
    });
  }
}
export default {
  async scheduled(_event: unknown, env: DemoBindings) {
    configuration(env);
    await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).fetch(
      "https://internal/sweep",
      { method: "POST" },
    );
  },
  async queue(batch: MessageBatch<GatewayEvent>, env: DemoBindings) {
    configuration(env);
    const live = [];
    for (const message of batch.messages) {
      if (
        await workspaceExists(env.DB, workspaceScope(message.body.workspaceId))
      )
        live.push(message);
      else message.ack();
    }
    await consumeEvents({ ...batch, messages: live }, env, demoEgress(env));
  },
  async fetch(request: Request, env: DemoBindings): Promise<Response> {
    try {
      configuration(env);
      const url = new URL(request.url);
      const address = request.headers.get("CF-Connecting-IP");
      if (
        !address ||
        !(await env.CLIENT_LIMITER.limit({ key: `demo:${sha256Hex(address)}` }))
          .success
      )
        return html("<p>Try again later.</p>", 429);
      if (url.origin !== env.PUBLIC_ORIGIN)
        return html("<p>Origin refused.</p>", 421);
      if (url.pathname === "/" && request.method === "GET")
        return html(
          '<p>One-hour sandbox. All mail, money, weather and credentials are synthetic; no providers or LLMs are called.</p><form method="post" action="/try"><button>Try it</button></form>',
        );
      if (url.pathname === "/try" && request.method === "POST") {
        if (!sameOrigin(request, env))
          return html("<p>Origin refused.</p>", 403);
        const ip = request.headers.get("CF-Connecting-IP");
        if (
          !ip ||
          !(await env.DEMO_LIMITER.limit({ key: sha256Hex(ip) })).success
        )
          return html("<p>Try again later.</p>", 429);
        const response = await env.DIRECTORY.get(
          env.DIRECTORY.idFromName("directory"),
        ).fetch("https://internal/create", { method: "POST" });
        if (!response.ok)
          return html(
            "<p>Sandbox temporarily unavailable.</p>",
            response.status,
          );
        const room = (await response.json()) as {
          id: string;
          owner: string;
          key: string;
          expiresAt: number;
        };
        const prefix = `/demo/${room.id}`;
        const page = html(
          `<p>Save this synthetic agent key now. It is shown once; expires in one hour.</p><pre>${escapeHtml(room.key)}</pre><p>Endpoint: <code>${escapeHtml(env.PUBLIC_ORIGIN + prefix + "/mcp")}</code></p><p>Use Streamable HTTP with an Authorization: Bearer header. Keep the key out of URLs and logs.</p><p><a href="${prefix}/">Open your approval inbox</a></p>`,
        );
        page.headers.set(
          "Set-Cookie",
          `${cookieName}=${room.owner}; Path=${prefix}/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600`,
        );
        return page;
      }
      const match = /^\/demo\/([a-f0-9-]{36})(\/.*)$/.exec(url.pathname);
      if (
        !match ||
        !(
          /^(\/|\/mcp|\/approvals|\/audit|\/tools|\/rug-pull)$/.test(
            match[2]!,
          ) || /^\/decide\/[a-f0-9]{64}\/(approved|denied)$/.test(match[2]!)
        )
      )
        return html("<p>Not found.</p>", 404);
      const forwarded = new Request(
        `${env.PUBLIC_ORIGIN}${match[2]}${url.search}`,
        request,
      );
      return env.ROOMS.get(env.ROOMS.idFromName(match[1]!)).fetch(
        forwarded.url,
        {
          redirect: "manual",
          method: forwarded.method,
          headers: Object.fromEntries(forwarded.headers),
          ...(forwarded.body
            ? {
                body: forwarded.body as unknown as import("@cloudflare/workers-types").ReadableStream,
              }
            : {}),
        },
      ) as unknown as Promise<Response>;
    } catch {
      return html("<p>Sandbox unavailable.</p>", 503);
    }
  },
};
