import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import fake from "../../packages/testkit/src/fake-http";
/** A durable fixture keeps unsolicited legacy streams in a single request context. */
export class FakeUpstream {
  fetch(request: Request): Promise<Response> {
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
