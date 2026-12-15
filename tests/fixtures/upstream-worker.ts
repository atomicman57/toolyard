import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { FakeAuthorizationServer } from "../../packages/testkit/src/fake-authorization-server";
import fake from "../../packages/testkit/src/fake-http";

/** An MCP server that takes tokens from one of two authorization servers. The
 * second one exists to play the attacker in a mix-up.
 */
const OAUTH_RESOURCE = "https://oauth.example/mcp";

/** A durable fixture keeps unsolicited legacy streams in a single request context.
 * It also plays the resolver for the synthetic egress, so a test can repoint the
 * upstream's DNS, and counts the MCP requests that reached it. Neither control
 * route is counted or needs the upstream's bearer.
 */
export class FakeUpstream {
  private address = "93.184.216.34";
  private requests = 0;
  private readonly authorizationServers = {
    "as.example": new FakeAuthorizationServer("https://as.example", {
      "static-client": "fake-client-secret",
    }),
    "other-as.example": new FakeAuthorizationServer("https://other-as.example"),
  };
  private async oauth(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const name = url.hostname as keyof typeof this.authorizationServers;
    const server = this.authorizationServers[name];
    if (server) {
      if (url.pathname === "/__settings") {
        server.reset((await request.json()) as object);
        return Response.json({});
      }
      if (url.pathname === "/__requests") return Response.json(server.requests);
      if (url.pathname === "/__revoke-access") server.revokeAccess();
      else if (url.pathname === "/__revoke-all") server.revokeAll();
      else return server.fetch(request);
      return Response.json({});
    }
    if (url.hostname !== "oauth.example") return undefined;
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return Response.json({
        resource: OAUTH_RESOURCE,
        authorization_servers: ["https://as.example"],
        scopes_supported: ["tools"],
      });
    if (
      !this.authorizationServers["as.example"].admits(
        request.headers.get("Authorization"),
        OAUTH_RESOURCE,
      )
    )
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="https://oauth.example/.well-known/oauth-protected-resource/mcp"`,
        },
      });
    const admitted = new Request(request);
    admitted.headers.set("Authorization", "Bearer fake-downstream-credential");
    return fake.fetch(admitted);
  }
  async fetch(request: Request): Promise<Response> {
    const oauth = await this.oauth(request);
    if (oauth) return oauth;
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
      redirect: "manual",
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
