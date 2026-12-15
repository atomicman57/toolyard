import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  OAuthAuthorizationServer,
} from "@cloudflare/workers-oauth-provider";
import type { KVNamespace } from "@cloudflare/workers-types";
import type { repositories } from "@toolyard/db";
import { boundedBody } from "./body";
import { CALLBACK_PATH } from "./downstream-oauth";
import { hashApiKey } from "./keys";
import { type Owner, ownerSessions } from "./owner";
import { consentPage, messagePage, PAGE_HEADERS, signInPage } from "./pages";

type ScopedRepositories = ReturnType<typeof repositories>;
export interface OAuthBindings {
  OAUTH_KV: KVNamespace;
}
/** One scope on purpose: the agent the owner picks at consent, with its profiles,
 * decides what a client may do. Scopes would be a second policy to keep in step.
 */
export const TOOLS_SCOPE = "mcp:tools";
export const ACCESS_TOKEN_SECONDS = 15 * 60;
export const REFRESH_TOKEN_SECONDS = 7 * 24 * 60 * 60;
const FORM_LIMIT = 16 * 1024;
interface GrantProps {
  readonly workspaceId: string;
  readonly agentId: string;
}
export interface AgentOAuthOptions {
  /** The gateway's public origin, for example `https://tools.example.com`. Fixed by
   * the deployment; never taken from a request's Host header.
   */
  readonly issuer: string;
  readonly workspaceId: string;
  readonly owner: Owner;
}
interface IssuedRefresh {
  readonly userId: string;
  readonly grantId: string;
}
export type TokenResult =
  { readonly agentId: string } | "invalid_token" | "insufficient_scope";

/** Kept apart from the library's own prefixes; holds a hash, never the token. */
const issuedKey = async (token: string) =>
  `issued-refresh:${await hashApiKey(token)}`;

const page = (
  body: ReturnType<typeof messagePage>,
  status = 200,
  headers: HeadersInit = PAGE_HEADERS,
) => new Response(String(body), { status, headers });
const refused = (title: string, message: string, status = 400) =>
  page(messagePage(title, message), status);

/** Fixed text for each outcome: nothing the other server sent is shown. */
const CONNECT_FAILURES: Readonly<Record<string, string>> = {
  unknown: "This link was already used, or is older than 10 minutes.",
  refused: "The server's sign-in page did not grant access.",
  moved: "The server's address changed while you were signing in.",
  issuer_mismatch:
    "The answer came from a different authorization server than the one you started with. Nothing was sent to either.",
  grant_rejected: "The authorization server rejected the sign-in.",
};

/** OAuth 2.1 for agents: the gateway is both the authorization server and the
 * protected resource. Protocol endpoints belong to workers-oauth-provider; this
 * module owns who may consent, what a grant means, and what a token is worth.
 */
export function agentOAuth(options: AgentOAuthOptions) {
  const { issuer, workspaceId, owner } = options;
  if (new URL(issuer).origin !== issuer)
    throw new Error("issuer must be a bare origin");
  const resource = `${issuer}/mcp`;
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource/mcp`;
  const server = new OAuthAuthorizationServer<OAuthBindings>({
    issuer,
    resources: [resource],
    scopesSupported: [TOOLS_SCOPE, "offline_access"],
    clientIdMetadataDocumentEnabled: true,
    // Deprecated by MCP, but many clients still have nothing else.
    clientRegistrationEndpoint: `${issuer}/oauth/register`,
    clientRegistrationTTL: REFRESH_TOKEN_SECONDS,
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_SECONDS,
    // The default logs descriptions, which can quote what a client sent.
    onError: ({ code, status }) => {
      console.warn(JSON.stringify({ event: "oauth.error", code, status }));
    },
  });
  /** Only our own pages may follow sign-in, or it would be an open redirect. */
  function destination(next: string | null): string | undefined {
    if (!next?.startsWith("/")) return undefined;
    const url = new URL(next, issuer);
    return url.origin === issuer &&
      (url.pathname === "/authorize" ||
        url.pathname === CALLBACK_PATH ||
        url.pathname === "/enroll")
      ? `${url.pathname}${url.search}`
      : undefined;
  }
  const form = async (request: Request) =>
    new URLSearchParams(await boundedBody(request, FORM_LIMIT));
  /** Browsers always send Origin on a POST, so a missing one is refused too. */
  const sameOrigin = (request: Request) =>
    request.headers.get("Origin") === issuer;

  /** Refresh-token reuse ends the grant (RFC 9700 section 4.14.2). The library only
   * rejects a superseded token, so this remembers the hash of every refresh token the
   * endpoint issues. One that was issued here and no longer works was either replayed
   * or lost its place to a replay: two parties hold the chain, so neither keeps it.
   */
  async function token(
    request: Request,
    env: OAuthBindings,
    context: Parameters<typeof server.fetch>[2],
  ): Promise<Response> {
    let presented: string | null;
    try {
      presented = (await form(request.clone() as Request)).get("refresh_token");
    } catch {
      return Response.json(
        { error: "invalid_request" },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      );
    }
    const response = await server.fetch(request, env, context);
    const result = (await response
      .clone()
      .json()
      .catch(() => undefined)) as
      | { error?: string; access_token?: string; refresh_token?: string }
      | undefined;
    if (response.ok && result?.access_token && result.refresh_token) {
      const issued = await server
        .getOAuthApi(env)
        .unwrapToken(result.access_token);
      // Fail closed: an unrecorded token could be replayed unnoticed. The client
      // still holds the previous one, which the library honours for a retry.
      if (!issued) throw new Error("Issued token not recorded");
      await env.OAUTH_KV.put(
        await issuedKey(result.refresh_token),
        JSON.stringify({
          userId: issued.userId,
          grantId: issued.grantId,
        } satisfies IssuedRefresh),
        { expirationTtl: REFRESH_TOKEN_SECONDS },
      );
    } else if (presented && result?.error === "invalid_grant") {
      const reused = await env.OAUTH_KV.get<IssuedRefresh>(
        await issuedKey(presented),
        "json",
      );
      if (reused) {
        await server
          .getOAuthApi(env)
          .revokeGrant(reused.grantId, reused.userId);
        console.warn(
          JSON.stringify({
            event: "oauth.refresh_reused",
            workspaceId,
            agentId: reused.userId,
            grantId: reused.grantId,
          }),
        );
      }
    }
    return response;
  }

  async function showConsent(
    request: Request,
    env: OAuthBindings,
    repo: ScopedRepositories,
  ): Promise<Response> {
    const url = new URL(request.url);
    // Sign in first: an anonymous visitor can't make the gateway fetch a client
    // document, write to KV, or learn the agents' names.
    if (!(await ownerSessions(owner, repo).active(request)))
      return page(signInPage(`${url.pathname}${url.search}`, false), 401);
    const oauth = server.getOAuthApi(env);
    const asked = await oauth.parseAuthRequest(request);
    // The library requires PKCE of public clients only. OAuth 2.1 wants it always.
    if (!asked.codeChallenge || asked.codeChallengeMethod !== "S256")
      return Response.redirect(
        authorizationErrorRedirect(
          asked,
          "invalid_request",
          "PKCE with S256 is required",
        ),
        302,
      );
    const details = await oauth.describeConsent(asked);
    const agents = (await repo.agents.list()).filter(
      (agent) => agent.revokedAt === null,
    );
    const consent = await oauth.beginConsent(asked);
    for (const [name, value] of Object.entries(PAGE_HEADERS))
      consent.headers.set(name, value);
    return page(
      consentPage(details, agents, consent.handle),
      200,
      consent.headers,
    );
  }

  async function decideConsent(
    request: Request,
    env: OAuthBindings,
    repo: ScopedRepositories,
  ): Promise<Response> {
    if (!sameOrigin(request))
      return refused("Request refused", "This form was sent from elsewhere.");
    if (!(await ownerSessions(owner, repo).active(request)))
      return refused(
        "Signed out",
        "Your session ended. Start again from the app.",
        401,
      );
    const fields = await form(request);
    const handle = fields.get("handle") ?? "";
    const oauth = server.getOAuthApi(env);
    if (fields.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const agent = await repo.agents.get(fields.get("agent") ?? "");
    if (!agent || agent.revokedAt !== null)
      return refused(
        "No agent chosen",
        "Choose an active agent. Go back and try again.",
      );
    const approved = await oauth.approveConsent(request, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      // From storage, where validation left it; never rebuilt from the form.
      request: approved.request,
      userId: agent.id,
      metadata: {},
      scope: [
        TOOLS_SCOPE,
        ...(approved.request.scope.includes("offline_access")
          ? ["offline_access"]
          : []),
      ],
      props: { workspaceId, agentId: agent.id } satisfies GrantProps,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  }

  return {
    issuer,
    /** Sent with every 401 and 403, so a client can find its way to consent. */
    challenge: (error?: "invalid_token" | "insufficient_scope") =>
      `Bearer realm="toolyard"${error ? `, error="${error}"` : ""}, resource_metadata="${metadataUrl}", scope="${TOOLS_SCOPE}"`,

    /** RFC 9728 metadata, at the path-specific URL and its root fallback. */
    protectedResource: () =>
      Response.json(
        {
          resource,
          authorization_servers: [issuer],
          scopes_supported: [TOOLS_SCOPE],
          bearer_methods_supported: ["header"],
          resource_name: "Toolyard",
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        },
      ),

    /** Server metadata, token, revocation and registration endpoints. */
    protocol: (
      request: Request,
      env: OAuthBindings,
      context: Parameters<typeof server.fetch>[2],
    ) =>
      request.method === "POST" &&
      new URL(request.url).pathname === "/oauth/token"
        ? token(request, env, context)
        : server.fetch(request, env, context),

    async authorize(
      request: Request,
      env: OAuthBindings,
      repo: ScopedRepositories,
    ): Promise<Response> {
      try {
        if (request.method === "GET")
          return await showConsent(request, env, repo);
        if (request.method === "POST")
          return await decideConsent(request, env, repo);
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, POST" },
        });
      } catch (error) {
        // `redirectTo` is set only once the client and its exact redirect URI have
        // been validated; anything earlier stays on this page.
        if (error instanceof AuthorizationError && error.redirectTo)
          return Response.redirect(error.redirectTo, 302);
        if (error instanceof CimdFetchError)
          return refused(
            "App not verified",
            "The app's identity document could not be fetched or is not valid.",
          );
        if (error instanceof AuthorizationError)
          return refused("Request not valid", error.description);
        throw error;
      }
    },

    /** Where a downstream server's authorization server returns the owner. Needs the
     * owner's session as well as the state, so a leaked callback URL is useless.
     */
    async connected(
      request: Request,
      repo: ScopedRepositories,
      finish: (body: string) => Promise<Response>,
    ): Promise<Response> {
      const url = new URL(request.url);
      if (!(await ownerSessions(owner, repo).active(request)))
        return page(signInPage(`${url.pathname}${url.search}`, false), 401);
      const response = await finish(
        JSON.stringify(
          Object.fromEntries(
            ["state", "code", "iss"].flatMap((name) => {
              const value = url.searchParams.get(name);
              return value === null ? [] : [[name, value]];
            }),
          ),
        ),
      );
      if (response.ok)
        return page(
          messagePage(
            "Server connected",
            "Toolyard can now use this server. Sync it to review its tools.",
          ),
        );
      const { outcome } = (await response.json()) as { outcome?: string };
      return refused(
        "Server not connected",
        (outcome && CONNECT_FAILURES[outcome]) ??
          "Something went wrong. Start connecting again.",
        response.status,
      );
    },

    async signIn(request: Request, repo: ScopedRepositories) {
      if (request.method !== "POST" || !sameOrigin(request))
        return { failed: false, response: refused("Not found", "", 404) };
      const fields = await form(request);
      const next = destination(fields.get("next"));
      if (!next)
        return {
          failed: false,
          response: refused("Nothing to sign in to", "Start from the app."),
        };
      const cookie = await ownerSessions(owner, repo).open(
        fields.get("token") ?? undefined,
      );
      return cookie
        ? {
            failed: false,
            response: new Response(null, {
              status: 303,
              headers: {
                Location: next,
                "Set-Cookie": cookie,
                "Cache-Control": "no-store",
              },
            }),
          }
        : { failed: true, response: page(signInPage(next, true), 401) };
    },

    /** Validates a presented access token. The caller still has to check that the
     * agent is active: KV can serve a revoked grant for up to a minute, D1 can't.
     */
    async authenticate(
      token: string,
      env: OAuthBindings,
    ): Promise<TokenResult> {
      const valid = await server.validateToken(resource, token, env);
      const props = valid?.props as Partial<GrantProps> | undefined;
      if (
        !valid ||
        valid.audience !== resource ||
        props?.workspaceId !== workspaceId ||
        typeof props.agentId !== "string" ||
        props.agentId !== valid.userId
      )
        return "invalid_token";
      return valid.scope.includes(TOOLS_SCOPE)
        ? { agentId: props.agentId }
        : "insufficient_scope";
    },

    grants: {
      async list(agentId: string, env: OAuthBindings) {
        const oauth = server.getOAuthApi(env);
        const found = [];
        let cursor: string | undefined;
        do {
          const result = await oauth.listUserGrants(
            agentId,
            cursor ? { cursor } : {},
          );
          found.push(...result.items);
          cursor = result.cursor;
        } while (cursor);
        return found.map(({ id, clientId, scope, createdAt, expiresAt }) => ({
          id,
          clientId,
          scope,
          createdAt,
          expiresAt: expiresAt ?? null,
        }));
      },
      revoke: (agentId: string, grantId: string, env: OAuthBindings) =>
        server.getOAuthApi(env).revokeGrant(grantId, agentId),
    },

    /** Sweeps expired and orphaned KV records in one bounded batch. */
    purge: (env: OAuthBindings) => server.purgeExpiredData(env),
  };
}
export type AgentOAuth = ReturnType<typeof agentOAuth>;
