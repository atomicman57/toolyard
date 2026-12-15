import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server(
  { name: "synthetic-stdio", version: "0.1.0" },
  { capabilities: { tools: { listChanged: true } } },
);
server.setRequestHandler("tools/list", async () => ({
  tools: [
    {
      name: "echo",
      description: "Synthetic local echo",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
    },
  ],
}));
server.setRequestHandler("tools/call", async (request) => ({
  content: [
    { type: "text", text: String(request.params.arguments?.message ?? "") },
  ],
}));
await server.connect(new StdioServerTransport());
