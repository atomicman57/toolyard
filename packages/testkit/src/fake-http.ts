import { createMcpHandler, Server } from "@modelcontextprotocol/server";

let description = "Fake echo";
const legacyListeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
const handler = createMcpHandler(() => {
  const server = new Server(
    { name: "toolyard-fake", version: "0.0.0" },
    { capabilities: { tools: { listChanged: true } } },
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
        description,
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
  server.setRequestHandler("tools/call", async (request) => {
    // biome-ignore lint/complexity/useLiteralKeys: strict index-signature access
    const message = String(request.params.arguments?.["message"] ?? "");
    // A tool-level failure is a successful JSON-RPC result with isError set.
    if (message === "synthetic-tool-error")
      return {
        isError: true,
        content: [{ type: "text" as const, text: "synthetic tool failure" }],
      };
    return {
      content: [{ type: "text" as const, text: message || "fake-result" }],
    };
  });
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
    const url = new URL(request.url);
    // One host, three ways to authenticate. Each refuses the others' credentials,
    // so a gateway that sends the wrong one (or any, to the open server) fails.
    const authorization = request.headers.get("Authorization");
    const apiKey = request.headers.get("X-Api-Key");
    const admitted =
      url.pathname === "/open/mcp"
        ? authorization === null && apiKey === null
        : url.pathname === "/header/mcp"
          ? authorization === null && apiKey === "fake-header-credential"
          : authorization === "Bearer fake-downstream-credential" &&
            apiKey === null;
    if (!admitted) return new Response(null, { status: 401 });
    if (url.pathname === "/__listeners")
      return Response.json({
        modern: Number(
          "listenerCount" in handler.bus ? handler.bus.listenerCount : 0,
        ),
        legacy: legacyListeners.size,
      });
    if (url.pathname === "/__change") {
      description = url.searchParams.get("text") ?? "Changed echo";
      // `silent=1` changes the definition without telling anyone, like an
      // upstream that never sends list_changed.
      if (url.searchParams.get("silent") === "1")
        return Response.json({ changed: true });
      handler.notify.toolsChanged();
      for (const listener of legacyListeners) {
        try {
          listener.enqueue(
            new TextEncoder().encode(
              'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
            ),
          );
        } catch {
          legacyListeners.delete(listener);
        }
      }
      return Response.json({ changed: true });
    }
    if (url.pathname === "/legacy") {
      if (request.method === "GET") {
        let listener: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            listener = controller;
            legacyListeners.add(controller);
          },
          cancel() {
            legacyListeners.delete(listener);
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (request.method === "POST") {
        const body = (await request.clone().json()) as {
          method?: string;
          id?: string | number;
        };
        if (body.method === "server/discover")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Legacy fixture" },
          });
      }
    }
    if (new URL(request.url).pathname === "/failure")
      return Response.json(
        { error: "fake-downstream-credential" },
        { status: 500 },
      );
    if (new URL(request.url).pathname === "/overflow")
      return excessive.fetch(request);
    if (new URL(request.url).pathname === "/large")
      return largeResult.fetch(request);
    if (url.pathname === "/invalid-output") return invalidOutput.fetch(request);
    return handler.fetch(request);
  },
};

const invalidOutput = createMcpHandler(() => {
  const server = new Server(
    { name: "invalid-output", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "bad",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { count: { type: "number" } },
          required: ["count"],
        },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "synthetic" }],
    structuredContent: { count: "wrong-type" },
  }));
  return server;
});
