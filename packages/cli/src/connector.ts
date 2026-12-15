import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import WebSocket from "ws";
export interface LocalServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}
export type ConnectorConfig = Record<string, LocalServer>;
export interface ConnectorSocket {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
}
export function connectorConfig(value: unknown): ConnectorConfig {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length > 16
  )
    throw new Error("Invalid connector config");
  for (const [id, server] of Object.entries(value)) {
    const s = server as LocalServer;
    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
      !s ||
      typeof s.command !== "string" ||
      !s.command ||
      s.command.length > 4096 ||
      (s.args !== undefined &&
        (!Array.isArray(s.args) ||
          s.args.length > 128 ||
          !s.args.every((a) => typeof a === "string" && a.length <= 8192))) ||
      (s.env !== undefined &&
        (!s.env ||
          typeof s.env !== "object" ||
          !Object.entries(s.env).every(
            ([key, value]) =>
              /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string",
          )))
    )
      throw new Error("Invalid connector config");
  }
  return value as ConnectorConfig;
}
/** Execute only commands in the operator's local allow-list, never remotely
 * supplied command text. No shell, no inherited secret environment and no stderr.
 */
export function serveConnector(
  socket: ConnectorSocket,
  config: ConnectorConfig,
) {
  const sessions = new Map<
    string,
    {
      transport: StdioClientTransport;
      serverId: string;
      ready: Promise<void>;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let closed = false;
  const stop = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    await session.transport.close().catch(() => {});
  };
  const close = async () => {
    closed = true;
    await Promise.all([...sessions.keys()].map(stop));
  };
  socket.addEventListener("close", () => {
    void close();
  });
  socket.addEventListener("message", (event) => {
    void (async () => {
      let session = "";
      let serverId = "";
      let id: unknown;
      try {
        const text =
          typeof event.data === "string" ? event.data : String(event.data);
        if (Buffer.byteLength(text) > 70_000)
          throw new Error("Frame too large");
        const frame = JSON.parse(text) as {
          session: string;
          serverId: string;
          message: Parameters<StdioClientTransport["send"]>[0];
          close?: boolean;
        };
        session = frame.session;
        serverId = frame.serverId;
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session))
          throw new Error("Invalid session");
        if (frame.close) {
          await stop(session);
          return;
        }
        if (!frame.message || frame.message.jsonrpc !== "2.0")
          throw new Error("Invalid message");
        id = "id" in frame.message ? frame.message.id : undefined;
        const spec = config[serverId];
        if (!spec || closed) throw new Error("Unknown server");
        let local = sessions.get(session);
        if (!local) {
          if (sessions.size >= 32) throw new Error("Too many sessions");
          const transport = new StdioClientTransport({
            command: spec.command,
            args: spec.args ?? [],
            env: { PATH: process.env["PATH"] ?? "", ...spec.env },
            stderr: "ignore",
          });
          transport.onmessage = (message) => {
            const payload = JSON.stringify({ session, serverId, message });
            if (Buffer.byteLength(payload) > 1024 * 1024) {
              void stop(session);
              return;
            }
            if (!closed) socket.send(payload);
          };
          transport.onerror = () => {
            void stop(session);
          };
          local = {
            transport,
            serverId,
            ready: transport.start(),
            timer: setTimeout(() => {
              void stop(session);
            }, 5 * 60_000),
          };
          sessions.set(session, local);
        }
        if (local.serverId !== serverId) throw new Error("Session mismatch");
        await local.ready;
        await local.transport.send(frame.message);
      } catch {
        if (!closed && (typeof id === "string" || typeof id === "number"))
          socket.send(
            JSON.stringify({
              session,
              serverId,
              message: {
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message: "Local server unavailable" },
              },
            }),
          );
      }
    })();
  });
  return { close };
}
/** Outbound-only reconnect loop. A revoked device receives 401/close and retries
 * with bounded backoff; no token appears in a URL or log. Cancellation stops children.
 */
export async function connectLocal(
  origin: string,
  device: string,
  token: string,
  config: ConnectorConfig,
  signal: AbortSignal,
): Promise<void> {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    !/^tyd_[A-Za-z0-9_-]{43}$/.test(token) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(device)
  )
    throw new Error("Invalid connector settings");
  url.protocol = "wss:";
  url.pathname = `/connectors/${device}`;
  let attempt = 0;
  while (!signal.aborted) {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` },
      maxPayload: 70_000,
      handshakeTimeout: 10_000,
    });
    let refused = false;
    socket.once("unexpected-response", (request, response) => {
      refused = response.statusCode === 401 || response.statusCode === 403;
      response.resume();
      request.destroy();
      socket.terminate();
    });
    const local = serveConnector(socket as unknown as ConnectorSocket, config);
    await new Promise<void>((resolve) => {
      const stop = () => {
        socket.close();
        resolve();
      };
      signal.addEventListener("abort", stop, { once: true });
      socket.once("open", () => {
        attempt = 0;
      });
      socket.once("close", () => {
        signal.removeEventListener("abort", stop);
        resolve();
      });
      socket.once("error", () => {
        socket.terminate();
      });
    });
    await local.close();
    if (refused) throw new Error("Connector authorization refused");
    if (signal.aborted) break;
    await new Promise<void>((resolve) => {
      const stop = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve();
      };
      const timer = setTimeout(
        stop,
        Math.min(30_000, 500 * 2 ** Math.min(attempt++, 6)) +
          Math.floor(Math.random() * 250),
      );
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}
