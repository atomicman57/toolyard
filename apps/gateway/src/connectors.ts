import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as WorkerWebSocket,
} from "@cloudflare/workers-types";
import type { Client } from "@modelcontextprotocol/client";
import { repositories, workspaceScope } from "@toolyard/db";
import {
  MAX_RESULT_BYTES,
  type WatchableDownstream,
  withClientTransport,
} from "@toolyard/proxy";
import { boundedBody } from "./body";
import { registryRequest } from "./registry";

interface ConnectorBindings {
  DB: D1Database;
  REGISTRY: DurableObjectNamespace;
}
type Message = Parameters<
  NonNullable<Parameters<Client["connect"]>[0]["onmessage"]>
>[0];
interface Frame {
  session: string;
  serverId: string;
  message: Message;
}
interface Pending {
  resolve: (message: Message) => void;
  reject: () => void;
  timer: ReturnType<typeof setTimeout>;
}
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** One hibernatable outbound socket per device; no subprocess or command from the
 * gateway ever reaches this object. Only the operator's local config names commands.
 */
export class ConnectorHub {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: ConnectorBindings,
  ) {}
  private names() {
    const parts = this.ctx.id.name?.split(":");
    if (!parts || parts.length !== 2 || !parts.every((p) => ID.test(p)))
      throw new Error("Invalid hub");
    return { workspace: parts[0]!, device: parts[1]! };
  }
  private async active() {
    const { workspace, device } = this.names();
    const record = await repositories(
      this.env.DB,
      workspaceScope(workspace),
    ).devices.get(device);
    return !!record && record.revokedAt === null;
  }
  private key(frame: Frame) {
    return `${frame.session}:${"id" in frame.message ? String(frame.message.id) : "notification"}`;
  }
  private fail() {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject();
    }
    this.pending.clear();
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/disconnect") {
        for (const socket of this.ctx.getWebSockets())
          socket.close(1008, "Revoked");
        this.fail();
        return new Response(null, { status: 204 });
      }
      if (!(await this.active())) return new Response(null, { status: 401 });
      if (path === "/close" && request.method === "POST") {
        const body = JSON.parse(await boundedBody(request, 1024)) as {
          session?: unknown;
        };
        if (typeof body.session !== "string" || !ID.test(body.session))
          return new Response(null, { status: 400 });
        this.ctx
          .getWebSockets()[0]
          ?.send(JSON.stringify({ session: body.session, close: true }));
        return new Response(null, { status: 204 });
      }
      if (path === "/socket") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
          return new Response(null, { status: 426 });
        for (const socket of this.ctx.getWebSockets())
          socket.close(1012, "Replaced");
        this.fail();
        const pair = new (
          globalThis as unknown as {
            WebSocketPair: new () => { 0: WorkerWebSocket; 1: WorkerWebSocket };
          }
        ).WebSocketPair();
        const generation = crypto.randomUUID();
        pair[1].serializeAttachment({ generation });
        await this.ctx.storage.put("socket-generation", generation);
        this.ctx.acceptWebSocket(pair[1] as unknown as WorkerWebSocket);
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
        } as unknown as ResponseInit);
      }
      if (path === "/disconnect") {
        for (const socket of this.ctx.getWebSockets())
          socket.close(1008, "Revoked");
        this.fail();
        return new Response(null, { status: 204 });
      }
      if (path !== "/rpc" || request.method !== "POST")
        return new Response(null, { status: 404 });
      const frame = JSON.parse(await boundedBody(request, 70_000)) as Frame;
      if (
        !ID.test(frame.session) ||
        !ID.test(frame.serverId) ||
        !frame.message ||
        frame.message.jsonrpc !== "2.0"
      )
        return new Response(null, { status: 400 });
      const { workspace, device } = this.names();
      const server = await repositories(
        this.env.DB,
        workspaceScope(workspace),
      ).servers.get(frame.serverId);
      if (
        !server?.enabled ||
        server.transport !== "connector" ||
        server.connectorId !== device
      )
        return new Response(null, { status: 404 });
      const socket = this.ctx.getWebSockets()[0];
      if (!socket) return new Response(null, { status: 503 });
      if (this.pending.size >= 64) return new Response(null, { status: 429 });
      if (!("id" in frame.message)) {
        socket.send(JSON.stringify(frame));
        return new Response(null, { status: 202 });
      }
      const key = this.key(frame);
      if (this.pending.has(key)) return new Response(null, { status: 409 });
      const result = await new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(key);
          reject(new Error("Connector timeout"));
        }, 15_000);
        this.pending.set(key, {
          resolve,
          reject: () => reject(new Error("Connector unavailable")),
          timer,
        });
        try {
          socket.send(JSON.stringify(frame));
        } catch {
          clearTimeout(timer);
          this.pending.delete(key);
          reject(new Error("Connector unavailable"));
        }
      });
      return Response.json(result);
    } catch {
      return Response.json({ error: "connector_unavailable" }, { status: 503 });
    }
  }
  async webSocketMessage(
    socket: WorkerWebSocket,
    message: string | ArrayBuffer,
  ) {
    try {
      if (
        socket.deserializeAttachment()?.generation !==
        (await this.ctx.storage.get("socket-generation"))
      )
        return;
      if (!(await this.active())) {
        socket.close(1008, "Revoked");
        this.fail();
        return;
      }
      if (
        typeof message !== "string" ||
        new TextEncoder().encode(message).length > MAX_RESULT_BYTES
      ) {
        socket.close(1009, "Frame too large");
        this.fail();
        return;
      }
      const frame = JSON.parse(message) as Frame;
      if (
        !ID.test(frame.session) ||
        !ID.test(frame.serverId) ||
        !frame.message ||
        frame.message.jsonrpc !== "2.0"
      )
        throw new Error("Invalid frame");
      if ("method" in frame.message) {
        if (frame.message.method === "notifications/tools/list_changed") {
          const { workspace, device } = this.names();
          const server = await repositories(
            this.env.DB,
            workspaceScope(workspace),
          ).servers.get(frame.serverId);
          if (server?.connectorId === device && server.enabled)
            this.ctx.waitUntil(
              registryRequest(
                this.env.REGISTRY,
                workspace,
                `/servers/${encodeURIComponent(server.id)}/sync`,
                "POST",
              ).then(() => {}),
            );
        }
        return;
      }
      const key = this.key(frame);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);
      pending.resolve(frame.message);
    } catch {
      socket.close(1008, "Invalid frame");
      this.fail();
    }
  }
  async webSocketClose(socket: WorkerWebSocket) {
    if (
      socket.deserializeAttachment()?.generation ===
      (await this.ctx.storage.get("socket-generation"))
    )
      this.fail();
  }
  async webSocketError(socket: WorkerWebSocket) {
    await this.webSocketClose(socket);
  }
}

/** Uses the official SDK over correlated JSON-RPC, preserving its validation and
 * protocol negotiation without pretending a connector is public HTTP egress.
 */
export async function withConnector<T>(
  namespace: DurableObjectNamespace,
  workspace: string,
  device: string,
  serverId: string,
  signal: AbortSignal,
  operation: (remote: WatchableDownstream) => Promise<T>,
): Promise<T> {
  const stub = namespace.get(namespace.idFromName(`${workspace}:${device}`));
  const session = crypto.randomUUID();
  const transport: Parameters<Client["connect"]>[0] = {
    start: async () => {},
    send: async (message) => {
      signal.throwIfAborted();
      const response = await stub.fetch("https://connector.internal/rpc", {
        method: "POST",
        body: JSON.stringify({ session, serverId, message }),
      });
      if (!response.ok) throw new Error("Connector unavailable");
      if (response.status !== 202)
        transport.onmessage?.((await response.json()) as Message);
    },
    close: async () => {
      await stub
        .fetch("https://connector.internal/close", {
          method: "POST",
          body: JSON.stringify({ session }),
        })
        .catch(() => {});
      transport.onclose?.();
    },
  };
  return withClientTransport(transport, signal, (remote) =>
    operation({
      ...remote,
      watch: async () => {
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    }),
  );
}
