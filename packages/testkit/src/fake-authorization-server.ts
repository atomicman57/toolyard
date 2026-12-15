/** A small OAuth 2.1 authorization server, and the rule a protected MCP server
 * applies to its tokens. Strict where a client can get things wrong (PKCE, redirect
 * URI, resource, client authentication, single-use codes and refresh tokens), and
 * configurable where real servers differ. It approves every request without asking.
 */
export interface FakeAuthorizationServerSettings {
  /** Advertise Client ID Metadata Document support. */
  metadataDocuments: boolean;
  /** Offer dynamic registration. */
  registration: boolean;
  pkce: boolean;
  /** Seconds; null omits `expires_in`. */
  lifetime: number | null;
  issueRefreshToken: boolean;
  /** Overrides `iss` on the redirect; null omits it. */
  iss: string | null | undefined;
  /** Answer token requests with this status instead. */
  tokenStatus: number | undefined;
  /** Milliseconds to hold a token response, so concurrent callers overlap. */
  tokenDelay: number;
}
const defaults: FakeAuthorizationServerSettings = {
  metadataDocuments: true,
  registration: true,
  pkce: true,
  lifetime: 3600,
  issueRefreshToken: true,
  iss: undefined,
  tokenStatus: undefined,
  tokenDelay: 0,
};
interface Issued {
  readonly clientId: string;
  readonly resource: string | null;
}
export class FakeAuthorizationServer {
  settings = { ...defaults };
  /** Token requests by grant type, including refused ones. */
  requests: Record<string, number> = {};
  private serial = 0;
  private readonly clients = new Map<string, { secret: string | undefined }>();
  private readonly codes = new Map<
    string,
    Issued & { redirectUri: string; challenge: string }
  >();
  private readonly access = new Map<string, Issued & { expiresAt: number }>();
  private readonly refresh = new Map<string, Issued>();

  constructor(
    readonly issuer: string,
    /** Clients registered by hand, by ID. */
    preregistered: Record<string, string> = {},
  ) {
    for (const [id, secret] of Object.entries(preregistered))
      this.clients.set(id, { secret });
  }
  reset(settings: Partial<FakeAuthorizationServerSettings>) {
    this.settings = { ...defaults, ...settings };
    this.requests = {};
  }
  /** Whether a protected resource should accept this Authorization header. */
  admits(authorization: string | null, resource: string): boolean {
    const issued = this.access.get(
      /^Bearer (.+)$/.exec(authorization ?? "")?.[1] ?? "",
    );
    return (
      issued !== undefined &&
      issued.resource === resource &&
      issued.expiresAt > Date.now()
    );
  }
  /** Ends every access token at once, as a server-side revocation would. */
  revokeAccess() {
    this.access.clear();
  }
  revokeAll() {
    this.access.clear();
    this.refresh.clear();
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    switch (`${request.method} ${url.pathname}`) {
      case "GET /.well-known/oauth-authorization-server":
        return Response.json({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          ...(this.settings.registration
            ? { registration_endpoint: `${this.issuer}/register` }
            : {}),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: [
            "none",
            "client_secret_basic",
          ],
          ...(this.settings.pkce
            ? { code_challenge_methods_supported: ["S256"] }
            : {}),
          client_id_metadata_document_supported:
            this.settings.metadataDocuments,
          authorization_response_iss_parameter_supported: true,
        });
      case "POST /register": {
        const id = `registered-${++this.serial}`;
        this.clients.set(id, { secret: undefined });
        return Response.json(
          {
            ...((await request.json()) as object),
            client_id: id,
            token_endpoint_auth_method: "none",
          },
          { status: 201 },
        );
      }
      case "GET /authorize":
        return this.authorize(url.searchParams);
      case "POST /token":
        return this.token(request);
      default:
        return new Response(null, { status: 404 });
    }
  }
  private authorize(query: URLSearchParams): Response {
    const clientId = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    if (
      (!this.clients.has(clientId) && !clientId.startsWith("https://")) ||
      query.get("response_type") !== "code" ||
      query.get("code_challenge_method") !== "S256" ||
      !query.get("code_challenge")
    )
      return new Response("refused", { status: 400 });
    const code = `synthetic-code-${crypto.randomUUID()}`;
    this.codes.set(code, {
      clientId,
      redirectUri,
      resource: query.get("resource"),
      challenge: query.get("code_challenge") ?? "",
    });
    const location = new URL(redirectUri);
    location.searchParams.set("code", code);
    location.searchParams.set("state", query.get("state") ?? "");
    const iss =
      this.settings.iss === undefined ? this.issuer : this.settings.iss;
    if (iss !== null) location.searchParams.set("iss", iss);
    return new Response(null, {
      status: 302,
      headers: { Location: location.href },
    });
  }
  private async token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const grant = form.get("grant_type") ?? "";
    this.requests[grant] = (this.requests[grant] ?? 0) + 1;
    if (this.settings.tokenDelay)
      await new Promise((resolve) =>
        setTimeout(resolve, this.settings.tokenDelay),
      );
    if (this.settings.tokenStatus !== undefined)
      // Echoes what it was sent, as a careless server might in an error page.
      return new Response(`upstream error: ${form}`, {
        status: this.settings.tokenStatus,
      });
    const refuse = (error: string) => Response.json({ error }, { status: 400 });
    const basic = /^Basic (.+)$/.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    const [basicId, basicSecret] = basic
      ? atob(basic).split(":").map(decodeURIComponent)
      : [];
    const clientId = basicId ?? form.get("client_id") ?? "";
    const known = this.clients.get(clientId);
    if (known?.secret !== basicSecret) return refuse("invalid_client");
    let issued: Issued;
    if (grant === "authorization_code") {
      const code = this.codes.get(form.get("code") ?? "");
      this.codes.delete(form.get("code") ?? "");
      const digest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(form.get("code_verifier") ?? ""),
        ),
      );
      const challenge = btoa(String.fromCharCode(...digest))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      if (
        !code ||
        code.clientId !== clientId ||
        code.redirectUri !== form.get("redirect_uri") ||
        code.challenge !== challenge
      )
        return refuse("invalid_grant");
      issued = code;
    } else if (grant === "refresh_token") {
      const token = form.get("refresh_token") ?? "";
      const held = this.refresh.get(token);
      // Single use: a second refresh with the same token is refused.
      this.refresh.delete(token);
      if (held?.clientId !== clientId) return refuse("invalid_grant");
      issued = held;
    } else return refuse("unsupported_grant_type");
    if (form.get("resource") !== issued.resource)
      return refuse("invalid_target");
    const { clientId: id, resource } = issued;
    const access = `synthetic-access-${crypto.randomUUID()}`;
    const refresh = `synthetic-refresh-${crypto.randomUUID()}`;
    const { lifetime } = this.settings;
    this.access.set(access, {
      clientId: id,
      resource,
      expiresAt: Date.now() + (lifetime ?? 3600) * 1000,
    });
    if (this.settings.issueRefreshToken)
      this.refresh.set(refresh, { clientId: id, resource });
    return Response.json({
      access_token: access,
      token_type: "Bearer",
      ...(lifetime === null ? {} : { expires_in: lifetime }),
      ...(this.settings.issueRefreshToken ? { refresh_token: refresh } : {}),
    });
  }
}
