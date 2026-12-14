import { createMcpHandler, Server } from "@modelcontextprotocol/server";

const handler = createMcpHandler(() => {
  const server = new Server(
    { name: "toolyard-fake", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "zebra",
        description: "Fake second tool",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "echo",
        description: "Fake echo",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
      },
      {
        name: "blocked",
        description: "Fake hidden tool",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async (request) => ({
    content: [
      {
        type: "text",
        // biome-ignore lint/complexity/useLiteralKeys: strict index-signature access
        text: String(request.params.arguments?.["message"] ?? "fake-result"),
      },
    ],
  }));
  return server;
});
const excessive = createMcpHandler(() => {
  const server = new Server(
    { name: "oversized-fake", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: Array.from({ length: 257 }, (_, i) => ({
      name: `tool_${i}`,
      inputSchema: { type: "object" as const },
    })),
  }));
  return server;
});
const largeResult = createMcpHandler(() => {
  const server = new Server(
    { name: "large-fake", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [{ name: "echo", inputSchema: { type: "object" as const } }],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text" as const, text: "x".repeat(1024 * 1024 + 1) }],
  }));
  return server;
});
export default {
  async fetch(request: Request): Promise<Response> {
    if (
      request.headers.get("Authorization") !==
      "Bearer fake-downstream-credential"
    )
      return new Response(null, { status: 401 });
    if (new URL(request.url).pathname === "/failure")
      return Response.json(
        { error: "fake-downstream-credential" },
        { status: 500 },
      );
    if (new URL(request.url).pathname === "/overflow")
      return excessive.fetch(request);
    if (new URL(request.url).pathname === "/large")
      return largeResult.fetch(request);
    return handler.fetch(request);
  },
};
