import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  type Tool,
} from "@modelcontextprotocol/client";

export type { CallToolResult, Tool } from "@modelcontextprotocol/client";
export class DownstreamError extends Error {
  constructor(readonly code: "unavailable" | "invalid_catalog") {
    super(`Downstream ${code}`);
    this.name = "DownstreamError";
  }
}
export interface Downstream {
  list(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}
export interface DownstreamOptions {
  readonly url: string;
  readonly bearer: string;
  readonly signal: AbortSignal;
  readonly fetch?: typeof fetch;
}
/** One authenticated connection per operation. Never receives an agent's credential. */
export async function withDownstream<T>(
  options: DownstreamOptions,
  operation: (server: Downstream) => Promise<T>,
): Promise<T> {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new DownstreamError("unavailable");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new DownstreamError("unavailable");
  const requestFetch = options.fetch ?? fetch;
  const client = new Client(
    { name: "toolyard-proxy", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      redirect: "manual",
      headers: { Authorization: `Bearer ${options.bearer}` },
      signal: options.signal,
    },
    fetch: async (input, init) => {
      const response = await requestFetch(input, {
        ...init,
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400)
        throw new DownstreamError("unavailable");
      return response;
    },
  });
  async function safe<R>(operation: () => Promise<R>): Promise<R> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DownstreamError) throw error;
      throw new DownstreamError("unavailable");
    }
  }
  try {
    await safe(() => client.connect(transport));
    return await operation({
      list: () =>
        safe(async () => {
          const tools: Tool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const page = await client.listTools(
              cursor ? { cursor } : undefined,
              {
                cacheMode: "refresh",
              },
            );
            tools.push(...page.tools);
            cursor = page.nextCursor;
            if (cursor && (cursors.has(cursor) || cursors.size >= 100))
              throw new DownstreamError("invalid_catalog");
            if (cursor) cursors.add(cursor);
          } while (cursor);
          if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
            throw new DownstreamError("invalid_catalog");
          return tools;
        }),
      call: (name, args) =>
        safe(() => client.callTool({ name, arguments: args })),
    });
  } finally {
    await client.close().catch(() => {});
  }
}
