import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
/** Claude Desktop bridge. MCP is the only stdout output. */
export async function stdioBridge(url: string, key: string): Promise<void> {
  const remote = new Client(
    { name: "toolyard-stdio", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await remote.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: {
        redirect: "error",
        headers: { Authorization: `Bearer ${key}` },
      },
    }),
  );
  const server = new Server(
    { name: "toolyard", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler("tools/list", (params) =>
    remote.listTools(params.params),
  );
  server.setRequestHandler("tools/call", (params) =>
    remote.callTool(params.params),
  );
  remote.setNotificationHandler(
    "notifications/tools/list_changed",
    async () => {
      await server.notification({ method: "notifications/tools/list_changed" });
    },
  );
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void remote.close();
  };
  await server.connect(transport);
}
