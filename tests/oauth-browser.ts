import {
  Client,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { expect } from "vitest";
import { OWNER_TOKEN } from "./fixtures/owner";
import { decodeFieldAttribute } from "./html-attribute";
import { GATEWAY_ORIGIN, type registryHarness } from "./registry-harness";

type Sandbox = Awaited<ReturnType<typeof registryHarness>>;

/** The owner's browser, reduced to what the flow depends on: a cookie jar, the
 * Origin header on posts, and reading forms.
 */
export function ownerBrowser(sandbox: Sandbox) {
  const cookies = new Map<string, string>();
  async function visit(path: string, init: RequestInit = {}) {
    const response = await sandbox.raw(path, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        ...(cookies.size
          ? {
              Cookie: [...cookies]
                .map(([name, value]) => `${name}=${value}`)
                .join("; "),
            }
          : {}),
      },
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = header.split("; ");
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      if (attributes.includes("Max-Age=0")) cookies.delete(name);
      else cookies.set(name, pair.slice(separator + 1));
    }
    return response;
  }
  const post = (
    path: string,
    fields: Record<string, string>,
    origin: string | null = GATEWAY_ORIGIN,
  ) =>
    visit(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...(origin ? { Origin: origin } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });
  const field = (page: string, name: string) =>
    decodeFieldAttribute(
      new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "",
    );
  return {
    cookies,
    visit,
    post,
    field,
    /** Opens an authorize URL, signing in if asked, and returns the consent page. */
    async open(url: URL): Promise<string> {
      const path = `${url.pathname}${url.search}`;
      let response = await visit(path);
      if (response.status === 401) {
        const next = field(await response.text(), "next");
        expect(next).toBe(path);
        const signedIn = await post("/sign-in", { next, token: OWNER_TOKEN });
        expect(signedIn.status).toBe(303);
        expect(signedIn.headers.get("Location")).toBe(path);
        response = await visit(path);
      }
      const page = await response.text();
      expect(response.status, page).toBe(200);
      return page;
    },
    /** Submits the consent form and returns where the client is sent. */
    async decide(
      page: string,
      decision: "approve" | "deny",
      agent = "",
    ): Promise<URL> {
      const response = await post("/authorize", {
        handle: field(page, "handle"),
        agent,
        decision,
      });
      expect(response.status, await response.clone().text()).toBe(302);
      return new URL(response.headers.get("Location") ?? "");
    },
  };
}

/** An MCP client with OAuth, as the official SDK sees one. */
export function oauthClient(
  sandbox: Sandbox,
  options: { metadataUrl?: string } = {},
) {
  const saved: {
    client?: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
    tokens?: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
    verifier?: string;
    authorizationUrl?: URL;
    discovery?: OAuthDiscoveryState;
  } = {};
  const provider: OAuthClientProvider = {
    redirectUrl: "http://127.0.0.1:43210/callback",
    ...(options.metadataUrl ? { clientMetadataUrl: options.metadataUrl } : {}),
    clientMetadata: {
      client_name: "Synthetic <b>agent</b>",
      redirect_uris: ["http://127.0.0.1:43210/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => "synthetic-state",
    clientInformation: () => saved.client,
    saveClientInformation: (client) => {
      saved.client = client;
    },
    tokens: () => saved.tokens,
    saveTokens: (tokens) => {
      saved.tokens = tokens;
    },
    redirectToAuthorization: (url) => {
      saved.authorizationUrl = url;
    },
    saveCodeVerifier: (verifier) => {
      saved.verifier = verifier;
    },
    codeVerifier: () => saved.verifier ?? "",
    saveDiscoveryState: (state) => {
      saved.discovery = state;
    },
    discoveryState: () => saved.discovery,
  };
  const localFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== GATEWAY_ORIGIN) throw new Error(`Left ${url.origin}`);
    const response = await sandbox.raw(`${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      ...(request.body ? { body: await request.text() } : {}),
    });
    return new Response(
      response.body as unknown as ReadableStream<Uint8Array> | null,
      {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      },
    );
  };
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(`${GATEWAY_ORIGIN}/mcp`), {
      authProvider: provider,
      fetch: localFetch,
    });
  const client = () =>
    new Client(
      { name: "synthetic-oauth-agent", version: "0.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
  return {
    saved,
    provider,
    localFetch,
    client,
    transport,
    /** Runs discovery and registration; returns the URL the owner must open. */
    async begin(): Promise<URL> {
      await expect(client().connect(transport())).rejects.toThrow();
      if (!saved.authorizationUrl) throw new Error("No authorization URL");
      return saved.authorizationUrl;
    },
    /** Exchanges the callback and connects. */
    async finish(callback: URL): Promise<Client> {
      const exchange = transport();
      await exchange.finishAuth(callback.searchParams);
      const connected = client();
      await connected.connect(transport());
      return connected;
    },
  };
}
