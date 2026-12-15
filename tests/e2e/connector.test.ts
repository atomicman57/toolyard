import { fileURLToPath } from "node:url";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectorSocket,
  serveConnector,
} from "../../packages/cli/src/connector";
import { e2eSandbox } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
const sessions: Array<{ close: () => Promise<void> }> = [];
beforeAll(async () => {
  gateway = await e2eSandbox();
}, 30_000);
afterAll(async () => {
  await Promise.all(sessions.map((s) => s.close()));
  await gateway?.dispose();
});
it("reaches a real stdio MCP server over an outbound socket, reconnects, then revokes the device", async () => {
  const device = await gateway.admin<{ id: string; token: string }>(
    "/devices",
    { name: "Synthetic device" },
  );
  const connect = async () => {
    const response = await gateway.sandbox.raw(`/connectors/${device.id}`, {
      headers: {
        Authorization: `Bearer ${device.token}`,
        Upgrade: "websocket",
      },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const local = serveConnector(socket as unknown as ConnectorSocket, {
      local: {
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("../../packages/testkit/src/stdio.mjs", import.meta.url),
          ),
        ],
      },
    });
    const session = {
      close: async () => {
        if (socket.readyState === 1) socket.close();
        await local.close();
      },
    };
    sessions.push(session);
    return session;
  };
  const connection = await connect();
  await gateway.admin("/servers", {
    id: "local",
    slug: "local",
    displayName: "Synthetic local server",
    transport: "connector",
    connectorId: device.id,
    authKind: "none",
    enabled: true,
  });
  const tools = await gateway.admin<
    Array<{ name: string; fingerprint: string }>
  >("/servers/local/sync");
  expect(tools.map((t) => t.name)).toEqual(["echo"]);
  for (const tool of tools) await gateway.admin("/servers/local/approve", tool);
  const agent = await gateway.issueAgent("Local connector agent", [
    { serverGlob: "local", toolGlob: "echo", effect: "allow" },
  ]);
  const client = await gateway.connect(agent.key);
  const call = () =>
    client.callTool({
      name: "local__echo",
      arguments: { message: "stdio round trip" },
    });
  expect((await call()).content).toEqual([
    { type: "text", text: "stdio round trip" },
  ]);
  await connection.close();
  await expect(call()).rejects.toThrow("Downstream unavailable");
  await connect();
  expect((await call()).content).toEqual([
    { type: "text", text: "stdio round trip" },
  ]);
  await gateway.admin(`/devices/${device.id}/revoke`);
  await expect(call()).rejects.toThrow("Downstream unavailable");
  const retry = await gateway.sandbox.raw(`/connectors/${device.id}`, {
    headers: { Authorization: `Bearer ${device.token}`, Upgrade: "websocket" },
  });
  expect(retry.status).toBe(401);
  expect(
    JSON.stringify(await gateway.admin("/devices", undefined, "GET")),
  ).not.toContain(device.token);
});

const newDevice = (name: string) =>
  gateway.admin<{ id: string; token: string }>("/devices", { name });
const socket = (device: string, headers: Record<string, string>) =>
  gateway.sandbox.raw(`/connectors/${device}`, {
    headers: { Upgrade: "websocket", ...headers },
  });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const connectorServer = (id: string, connectorId: string) =>
  gateway.sandbox.admin("/servers", {
    id,
    slug: id,
    displayName: "Synthetic connector server",
    transport: "connector",
    connectorId,
    authKind: "none",
    enabled: true,
  });
it("refuses a socket without this device's own token, or from a browser", async () => {
  const device = await newDevice("Refusals");
  const other = await newDevice("Other device");
  for (const headers of [
    {},
    bearer("tyd_short"),
    bearer(`tyd_${"A".repeat(43)}`),
    bearer(other.token),
  ])
    expect((await socket(device.id, headers)).status).toBe(401);
  for (const id of [crypto.randomUUID(), "bad%20id", "a".repeat(200)])
    expect((await socket(id, bearer(device.token))).status).toBe(401);
  for (const origin of ["https://gateway.test", "https://evil.example"])
    expect(
      (await socket(device.id, { ...bearer(device.token), Origin: origin }))
        .status,
    ).toBe(403);
  const accepted = await socket(device.id, bearer(device.token));
  expect(accepted.status).toBe(101);
  accepted.webSocket?.accept();
  accepted.webSocket?.close();
});
it("registers connector servers only for an active device", async () => {
  const device = await newDevice("Soon revoked");
  const unknown = await connectorServer("no-device", crypto.randomUUID());
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toEqual({ error: "unknown_device" });
  await gateway.admin(`/devices/${device.id}/revoke`);
  expect((await connectorServer("revoked-device", device.id)).status).toBe(400);
});
it("never relays a server through a device it isn't bound to", async () => {
  const bound = await newDevice("Bound");
  const other = await newDevice("Not bound");
  expect((await connectorServer("bound-server", bound.id)).status).toBe(201);
  const hubs = (await gateway.sandbox.mf.getDurableObjectNamespace(
    "CONNECTORS",
    "isolate-a",
  )) as unknown as DurableObjectNamespace;
  const relay = async (device: string) =>
    (
      await hubs
        .get(hubs.idFromName(`workspace-a:${device}`))
        .fetch("https://connector.internal/rpc", {
          method: "POST",
          body: JSON.stringify({
            session: "session",
            serverId: "bound-server",
            message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
          }),
        })
    ).status;
  expect(await relay(other.id)).toBe(404);
  // The bound device passes that check and only lacks a live socket.
  expect(await relay(bound.id)).toBe(503);
});
