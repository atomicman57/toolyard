import { fileURLToPath } from "node:url";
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
