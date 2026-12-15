import {
  type AuthorizationServerMetadata,
  checkResourceAllowed,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  OAuthError,
  type OAuthTokens,
  refreshAuthorization,
  registerClient,
  resourceUrlFromServerUrl,
  selectClientAuthMethod,
  startAuthorization,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import { guardedFetch, outboundUrl, type PinnedEgress } from "./egress";

/** Codes only. Upstream text can quote a token or a secret back, so none of it is
 * kept on the error, not even as a cause.
 */
export class DownstreamOAuthError extends Error {
  constructor(
    readonly code:
      | "discovery_failed"
      | "unsupported_authorization_server"
      | "registration_unavailable"
      | "registration_failed"
      | "issuer_mismatch"
      | "grant_rejected"
      | "token_unavailable",
  ) {
    super(`Downstream OAuth ${code}`);
    this.name = "DownstreamOAuthError";
  }
}
const METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
type TokenAuthMethod = (typeof METHODS)[number];

/** What has to be remembered about an authorization server between requests. Fixed
 * when the owner starts connecting: later steps never rediscover it, so a server
 * that changes its metadata can't redirect a code or a refresh token elsewhere.
 */
export interface OAuthRegistration {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly tokenAuthMethod: TokenAuthMethod;
  readonly clientId: string;
  readonly registration: "static" | "metadata" | "dynamic";
  readonly resource: string | null;
  readonly scope: string | null;
}
export interface DownstreamTokens {
  readonly access: string;
  readonly refresh: string | undefined;
  /** Seconds, when the server says. */
  readonly expiresIn: number | undefined;
}
interface Transport {
  readonly egress: PinnedEgress;
  readonly signal: AbortSignal;
}
const fetcher = ({ egress, signal }: Transport): typeof fetch => {
  const send = guardedFetch(egress);
  return (input, init) => send(input, { ...init, signal });
};
/** A grant is worth keeping only if the server may still honour it. */
function tokenFailure(error: unknown): DownstreamOAuthError {
  return new DownstreamOAuthError(
    error instanceof OAuthError &&
      ["invalid_grant", "invalid_client", "unauthorized_client"].includes(
        error.code,
      )
      ? "grant_rejected"
      : "token_unavailable",
  );
}
function accepted(tokens: OAuthTokens): DownstreamTokens {
  const usable = (token: string) => /^[\x21-\x7e]{1,8192}$/.test(token);
  if (
    tokens.token_type.toLowerCase() !== "bearer" ||
    !usable(tokens.access_token) ||
    (tokens.refresh_token !== undefined && !usable(tokens.refresh_token))
  )
    throw new DownstreamOAuthError("token_unavailable");
  const seconds = tokens.expires_in;
  return {
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expiresIn:
      seconds !== undefined && Number.isFinite(seconds) && seconds >= 0
        ? seconds
        : undefined,
  };
}
/** The SDK takes whole metadata documents; these are the parts a token request uses. */
const tokenMetadata = (
  registration: OAuthRegistration,
): AuthorizationServerMetadata => ({
  issuer: registration.issuer,
  authorization_endpoint: registration.issuer,
  token_endpoint: registration.tokenEndpoint,
  response_types_supported: ["code"],
  token_endpoint_auth_methods_supported: [registration.tokenAuthMethod],
});
const clientInformation = (
  registration: OAuthRegistration,
  clientSecret: string | undefined,
) => ({
  client_id: registration.clientId,
  token_endpoint_auth_method: registration.tokenAuthMethod,
  ...(clientSecret !== undefined ? { client_secret: clientSecret } : {}),
});

export interface BeginOptions extends Transport {
  readonly url: string;
  readonly redirectUri: string;
  readonly state: string;
  /** The gateway's own client metadata document (CIMD). */
  readonly clientMetadataUrl: string;
  /** A client the owner registered by hand. Wins over the other two. */
  readonly client?: { readonly id: string; readonly secret?: string };
  /** Overrides what the server asks for. */
  readonly scope?: string;
}
export interface BeginResult {
  readonly registration: OAuthRegistration;
  readonly clientSecret: string | undefined;
  readonly codeVerifier: string;
  readonly authorizationUrl: string;
  /** The server promises `iss` on its redirects, so a missing one is refused. */
  readonly issRequired: boolean;
}
/** Finds the server's authorization server, identifies the gateway to it, and builds
 * the URL the owner must open.
 */
export async function beginAuthorization(
  options: BeginOptions,
): Promise<BeginResult> {
  const { url, redirectUri, clientMetadataUrl } = options;
  const send = fetcher(options);
  let info: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
  let challengedScope: string | undefined;
  try {
    outboundUrl(url);
    // Servers may name their metadata only in the 401 challenge.
    const probe = await send(url, { headers: { Accept: "text/event-stream" } });
    const challenge = extractWWWAuthenticateParams(probe);
    await probe.body?.cancel();
    challengedScope = challenge.scope;
    info = await discoverOAuthServerInfo(url, {
      fetchFn: send,
      ...(challenge.resourceMetadataUrl
        ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
        : {}),
    });
  } catch {
    throw new DownstreamOAuthError("discovery_failed");
  }
  const metadata = info.authorizationServerMetadata;
  if (!metadata) throw new DownstreamOAuthError("discovery_failed");
  let resource: string | null = resourceUrlFromServerUrl(url).href;
  try {
    // Every URL the owner's browser or a credential will be sent to.
    for (const endpoint of [
      metadata.issuer,
      metadata.authorization_endpoint,
      metadata.token_endpoint,
    ])
      outboundUrl(endpoint);
    // MCP: refuse a server that doesn't say it supports PKCE with S256.
    if (!metadata.code_challenge_methods_supported?.includes("S256"))
      throw new Error("pkce");
    if (info.resourceMetadata) {
      resource = info.resourceMetadata.resource;
      if (
        !checkResourceAllowed({
          requestedResource: resourceUrlFromServerUrl(url),
          configuredResource: resource,
        })
      )
        throw new Error("resource");
    }
  } catch {
    throw new DownstreamOAuthError("unsupported_authorization_server");
  }
  const scope =
    options.scope ??
    challengedScope ??
    info.resourceMetadata?.scopes_supported?.join(" ") ??
    null;
  let registration: OAuthRegistration["registration"];
  let client: {
    client_id: string;
    client_secret?: string | undefined;
    token_endpoint_auth_method?: string | undefined;
  };
  if (options.client) {
    registration = "static";
    client = {
      client_id: options.client.id,
      ...(options.client.secret !== undefined
        ? { client_secret: options.client.secret }
        : {}),
    };
  } else if (metadata.client_id_metadata_document_supported === true) {
    registration = "metadata";
    client = {
      client_id: clientMetadataUrl,
      token_endpoint_auth_method: "none",
    };
  } else {
    if (!metadata.registration_endpoint)
      throw new DownstreamOAuthError("registration_unavailable");
    registration = "dynamic";
    try {
      outboundUrl(metadata.registration_endpoint);
      client = await registerClient(info.authorizationServerUrl, {
        metadata,
        clientMetadata: clientMetadata(redirectUri),
        ...(scope ? { scope } : {}),
        fetchFn: send,
      });
    } catch {
      throw new DownstreamOAuthError("registration_failed");
    }
  }
  const method = METHODS.find(
    (method) =>
      method ===
      selectClientAuthMethod(
        client,
        metadata.token_endpoint_auth_methods_supported ?? [],
      ),
  );
  if (!method)
    throw new DownstreamOAuthError("unsupported_authorization_server");
  try {
    const started = await startAuthorization(info.authorizationServerUrl, {
      metadata,
      clientInformation: client,
      redirectUrl: redirectUri,
      state: options.state,
      ...(scope ? { scope } : {}),
      ...(resource ? { resource } : {}),
    });
    return {
      registration: {
        issuer: metadata.issuer,
        tokenEndpoint: metadata.token_endpoint,
        tokenAuthMethod: method,
        clientId: client.client_id,
        registration,
        resource,
        scope,
      },
      clientSecret: client.client_secret,
      codeVerifier: started.codeVerifier,
      authorizationUrl: started.authorizationUrl.href,
      issRequired:
        metadata.authorization_response_iss_parameter_supported === true,
    };
  } catch {
    throw new DownstreamOAuthError("unsupported_authorization_server");
  }
}

/** What the gateway says about itself, both when registering and at the metadata URL. */
export function clientMetadata(redirectUri: string) {
  return {
    client_name: "Toolyard",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export interface FinishOptions extends Transport {
  readonly registration: OAuthRegistration;
  readonly clientSecret: string | undefined;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly iss: string | undefined;
  readonly issRequired: boolean;
}
/** Exchanges the code at the endpoint recorded when the owner started. The issuer is
 * checked first (RFC 9207): in a mix-up, the code belongs to another server and must
 * not be sent to this one.
 */
export async function finishAuthorization(
  options: FinishOptions,
): Promise<DownstreamTokens> {
  const { registration } = options;
  try {
    validateAuthorizationResponseIssuer({
      iss: options.iss,
      expectedIssuer: registration.issuer,
      issParameterSupported: options.issRequired,
    });
  } catch {
    throw new DownstreamOAuthError("issuer_mismatch");
  }
  try {
    return accepted(
      await exchangeAuthorization(registration.issuer, {
        metadata: tokenMetadata(registration),
        clientInformation: clientInformation(
          registration,
          options.clientSecret,
        ),
        authorizationCode: options.code,
        ...(options.iss !== undefined ? { iss: options.iss } : {}),
        codeVerifier: options.codeVerifier,
        redirectUri: options.redirectUri,
        ...(registration.resource ? { resource: registration.resource } : {}),
        fetchFn: fetcher(options),
      }),
    );
  } catch (error) {
    throw error instanceof DownstreamOAuthError ? error : tokenFailure(error);
  }
}

export interface RefreshOptions extends Transport {
  readonly registration: OAuthRegistration;
  readonly clientSecret: string | undefined;
  readonly refreshToken: string;
}
export async function refreshTokens(
  options: RefreshOptions,
): Promise<DownstreamTokens> {
  const { registration } = options;
  try {
    return accepted(
      await refreshAuthorization(registration.issuer, {
        metadata: tokenMetadata(registration),
        clientInformation: clientInformation(
          registration,
          options.clientSecret,
        ),
        refreshToken: options.refreshToken,
        ...(registration.resource ? { resource: registration.resource } : {}),
        fetchFn: fetcher(options),
      }),
    );
  } catch (error) {
    throw error instanceof DownstreamOAuthError ? error : tokenFailure(error);
  }
}
