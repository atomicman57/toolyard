import { guardedFetch, outboundUrl, type PinnedEgress } from "./egress";

export type { EgressConnect, EgressSocket, PinnedEgress } from "./egress";
export { guardedFetch, outboundUrl } from "./egress";
export { HttpFramingError } from "./http1";
export {
  type BeginResult,
  beginAuthorization,
  clientMetadata,
  DownstreamOAuthError,
  type DownstreamTokens,
  finishAuthorization,
  type OAuthRegistration,
  refreshTokens,
} from "./oauth";
export {
  createPinnedEgress,
  type PinnedEgressOptions,
  RESOLVER_URL,
} from "./pinned-egress";
export const MAX_TOOLS = 256;
export const MAX_ARGUMENT_BYTES = 64 * 1024;
export const MAX_RESULT_BYTES = 1024 * 1024;

import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  type Tool,
} from "@modelcontextprotocol/client";

export type { CallToolResult, Tool } from "@modelcontextprotocol/client";
export class DownstreamError extends Error {
  constructor(
    /** `unauthorized` means the server answered 401, so it did nothing. */
    readonly code: "unavailable" | "unauthorized" | "invalid_catalog",
  ) {
    super(`Downstream ${code}`);
    this.name = "DownstreamError";
  }
}
export interface Downstream {
  list(): Promise<Tool[]>;
  call(
    name: string,
    args: Record<string, unknown>,
    traceparent?: string,
  ): Promise<CallToolResult>;
}
/** Adds upstream change subscriptions; only the registry coordinator watches. */
export interface WatchableDownstream extends Downstream {
  /** Resolves when the operation's signal aborts. */
  watch(onChange: () => Promise<void>): Promise<void>;
}
/** One request header that authenticates the gateway to a downstream server. */
export interface DownstreamCredential {
  readonly header: string;
  readonly value: string;
}
export interface DownstreamOptions {
  readonly url: string;
  /** Absent only for servers registered as needing no authentication. */
  readonly credential?: DownstreamCredential;
  readonly signal: AbortSignal;
  readonly egress: PinnedEgress;
}
/** One authenticated connection per operation. Never receives an agent's credential. */
export async function withDownstream<T>(
  options: DownstreamOptions,
  operation: (server: WatchableDownstream) => Promise<T>,
): Promise<T> {
  let url: URL;
  try {
    url = outboundUrl(options.url);
  } catch {
    throw new DownstreamError("unavailable");
  }
  const requestFetch = guardedFetch(options.egress);
  let unauthorized = false;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      redirect: "manual",
      headers: options.credential
        ? { [options.credential.header]: options.credential.value }
        : {},
      signal: options.signal,
    },
    fetch: async (input, init) => {
      const response = await requestFetch(input, {
        ...init,
        redirect: "manual",
      });
      if (response.status === 401) unauthorized = true;
      if (response.status >= 300 && response.status < 400)
        throw new DownstreamError("unavailable");
      if (!response.body) return response;
      const reader = response.body.getReader();
      let length = 0;
      const limited = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) {
            controller.close();
            return;
          }
          length += chunk.value.byteLength;
          if (length > MAX_RESULT_BYTES) {
            await reader.cancel();
            controller.error(new DownstreamError("unavailable"));
          } else controller.enqueue(chunk.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(limited, {
        status: response.status,
        headers: response.headers,
      });
    },
  });
  return withClientTransport(
    transport,
    options.signal,
    operation,
    () => unauthorized,
    options.credential ? credentialGuard(options.credential) : undefined,
  );
}

/** Shared official-SDK validation and limits for either downstream transport. */
export async function withClientTransport<T>(
  transport: Parameters<Client["connect"]>[0],
  signal: AbortSignal,
  operation: (remote: WatchableDownstream) => Promise<T>,
  unauthorized: () => boolean = () => false,
  validate: (value: unknown) => void = () => {},
): Promise<T> {
  const client = new Client(
    { name: "toolyard-proxy", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  async function safe<R>(operation: () => Promise<R>): Promise<R> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DownstreamError) throw error;
      throw new DownstreamError(
        unauthorized() ? "unauthorized" : "unavailable",
      );
    }
  }
  try {
    await safe(() => client.connect(transport));
    return await operation({
      watch: async (onChange) => {
        client.setNotificationHandler(
          "notifications/tools/list_changed",
          onChange,
        );
        const modern = client.getProtocolEra() === "modern";
        const subscription = modern
          ? await client.listen({ toolsListChanged: true }, { signal: signal })
          : undefined;
        try {
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
        } finally {
          await subscription?.close();
        }
      },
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
            if (tools.length + page.tools.length > MAX_TOOLS)
              throw new DownstreamError("invalid_catalog");
            validate(page);
            tools.push(...page.tools.map(publicTool));
            cursor = page.nextCursor;
            if (cursor && (cursors.has(cursor) || cursors.size >= 100))
              throw new DownstreamError("invalid_catalog");
            if (cursor) cursors.add(cursor);
          } while (cursor);
          if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
            throw new DownstreamError("invalid_catalog");
          return tools;
        }),
      call: (name, args, traceparent) =>
        safe(async () => {
          if (
            new TextEncoder().encode(JSON.stringify(args)).length >
            MAX_ARGUMENT_BYTES
          )
            throw new DownstreamError("unavailable");
          const result = await client.callTool({
            name,
            arguments: args,
            ...(traceparent ? { _meta: { traceparent } } : {}),
          });
          validate(result);
          return result;
        }),
    });
  } finally {
    await client.close().catch(() => {});
  }
}

/** Explicit allow-list: downstream extensions and _meta never enter an agent catalog. */
export function publicTool(tool: Tool): Tool {
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.description !== undefined
      ? { description: tool.description }
      : {}),
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema !== undefined
      ? { outputSchema: tool.outputSchema }
      : {}),
    ...(tool.annotations !== undefined
      ? { annotations: tool.annotations }
      : {}),
  };
}

/** Reject literal disclosure after JSON decoding, including JSON escapes. This
 * guards owned credentials, not arbitrary encodings or malicious providers. */
export function credentialGuard(credential: DownstreamCredential) {
  const secret =
    credential.header.toLowerCase() === "authorization"
      ? credential.value.replace(/^Bearer /i, "")
      : credential.value;
  return (value: unknown): void => {
    const walk = (item: unknown): boolean => {
      if (typeof item === "string") return item.includes(secret);
      if (Array.isArray(item)) return item.some(walk);
      if (item && typeof item === "object")
        return Object.entries(item).some(
          ([key, child]) => key.includes(secret) || walk(child),
        );
      return false;
    };
    if (secret && walk(value)) throw new DownstreamError("unavailable");
  };
}
