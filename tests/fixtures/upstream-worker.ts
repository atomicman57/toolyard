import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import fake from "../../packages/testkit/src/fake-http";

/** A durable fixture keeps unsolicited legacy streams in a single request context.
 * It also plays the resolver for the synthetic egress, so a test can repoint the
 * upstream's DNS, and counts the MCP requests that reached it. Neither control
 * route is counted or needs the upstream's bearer.
 */
export class FakeUpstream {
  private address = "93.184.216.34";
  private requests = 0;
  fetch(request: Request): Promise<Response> | Response {
    const url = new URL(request.url);
    if (url.pathname === "/__dns") {
      this.address = url.searchParams.get("set") ?? this.address;
      return Response.json([this.address]);
    }
    if (url.pathname === "/__requests") return Response.json(this.requests);
    if (!url.pathname.startsWith("/__")) this.requests++;
    return fake.fetch(request);
  }
}
export default {
  async fetch(
    request: Request,
    env: { UPSTREAM: DurableObjectNamespace },
  ): Promise<Response> {
    const response = await env.UPSTREAM.get(
      env.UPSTREAM.idFromName("synthetic"),
    ).fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      ...(request.body ? { body: await request.arrayBuffer() } : {}),
    });
    return new Response(
      response.body as unknown as ReadableStream<Uint8Array>,
      {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      },
    );
  },
};
