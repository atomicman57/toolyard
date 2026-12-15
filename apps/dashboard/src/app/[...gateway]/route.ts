import { gateway } from "../../lib/gateway";

const allowed = (path: string) =>
  ["/mcp", "/authorize", "/sign-in"].includes(path) ||
  path.startsWith("/oauth/") ||
  path.startsWith("/.well-known/") ||
  path.startsWith("/owner/");
async function proxy(request: Request) {
  const url = new URL(request.url);
  if (!allowed(url.pathname)) return new Response(null, { status: 404 });
  const headers = new Headers();
  for (const name of [
    "Authorization",
    "Content-Type",
    "Accept",
    "Origin",
    "Cookie",
    "MCP-Protocol-Version",
    "Mcp-Method",
    "Mcp-Name",
    "Last-Event-ID",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = request.body?.getReader();
  if (reader)
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 128 * 1024) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(chunk.value);
    }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  const response = await gateway(url.pathname + url.search, {
    method: request.method,
    headers,
    ...(body.length ? { body } : {}),
    signal: request.signal,
  });
  return new Response(response.body, {
    status: response.status,
    headers: response.headers,
  });
}
export const GET = proxy;
export const POST = proxy;
export const DELETE = proxy;
