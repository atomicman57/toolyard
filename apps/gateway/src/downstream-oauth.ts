import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { repositories, Secret, Server } from "@toolyard/db";
import {
  beginAuthorization,
  clientMetadata,
  DownstreamOAuthError,
  type DownstreamTokens,
  finishAuthorization,
  type OAuthRegistration,
  type PinnedEgress,
  refreshTokens,
} from "@toolyard/proxy";
import { type Envelope, type Keyring, vault } from "@toolyard/vault";
import { hashApiKey } from "./keys";

type ScopedRepositories = ReturnType<typeof repositories>;
export const CALLBACK_PATH = "/oauth/callback";
export const CLIENT_METADATA_PATH = "/oauth/client.json";
const FLOW_SECONDS = 10 * 60;
const NETWORK_TIMEOUT_MS = 10_000;
/** After a refresh fails for a reason that may pass, don't ask again for this long:
 * every waiting call would otherwise send its own request to a struggling server.
 */
const REFRESH_COOLDOWN_MS = 5_000;
const FLOW = "oauth-flow:";

/** The gateway's identity as an OAuth client, served at its own client ID (CIMD). */
export function clientDocument(publicOrigin: string) {
  return {
    client_id: `${publicOrigin}${CLIENT_METADATA_PATH}`,
    client_uri: publicOrigin,
    ...clientMetadata(`${publicOrigin}${CALLBACK_PATH}`),
  };
}

interface Flow {
  readonly serverId: string;
  /** The endpoint the owner chose to connect. The result is dropped if it moved. */
  readonly url: string;
  readonly registration: OAuthRegistration;
  readonly issRequired: boolean;
  readonly verifier: Envelope;
  readonly clientSecret: Envelope | undefined;
  readonly expiresAt: number;
}
export interface ConnectRequest {
  readonly client?: { readonly id: string; readonly secret?: string };
  readonly scope?: string;
}
/** Parses an owner's connect request. Undefined means the body doesn't fit. */
export function connectRequest(body: unknown): ConnectRequest | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return undefined;
  const { clientId, clientSecret, scope, ...extra } = body as Record<
    string,
    unknown
  >;
  const text = (value: unknown, limit: number): value is string =>
    typeof value === "string" &&
    value.length <= limit &&
    /^[\x20-\x7e]+$/.test(value);
  if (
    Object.keys(extra).length ||
    (clientId !== undefined && !text(clientId, 2048)) ||
    (clientSecret !== undefined &&
      (clientId === undefined || !text(clientSecret, 4096))) ||
    (scope !== undefined && !text(scope, 2048))
  )
    return undefined;
  return {
    ...(clientId !== undefined
      ? {
          client: {
            id: clientId,
            ...(clientSecret !== undefined ? { secret: clientSecret } : {}),
          },
        }
      : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

export interface DownstreamOAuthOptions {
  readonly storage: DurableObjectStorage;
  readonly workspaceId: string;
  readonly repo: () => ScopedRepositories;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  readonly publicOrigin: string;
  /** Runs `action` in the registry's write queue. */
  readonly serialize: <T>(action: () => Promise<T>) => Promise<T>;
}
/** The gateway as an OAuth client of downstream servers.
 *
 * Lives in the workspace's registry object because that is the one place every
 * isolate shares: refresh tokens are often single-use, so two refreshes at once
 * would look like theft to the authorization server and end the grant. Network
 * requests stay outside the write queue; only the results are written through it,
 * or with a compare-and-swap.
 */
export class DownstreamOAuth {
  private readonly refreshing = new Map<string, Promise<boolean>>();
  private readonly cooldown = new Map<string, number>();
  constructor(private readonly options: DownstreamOAuthOptions) {}

  private transport() {
    return {
      egress: this.options.egress,
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    };
  }
  private async seal(serverId: string, field: string, value: string) {
    return vault(this.options.keyring).seal(
      { workspaceId: this.options.workspaceId, serverId, field },
      new TextEncoder().encode(value),
    );
  }
  private async open(serverId: string, field: string, envelope: Envelope) {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await vault(this.options.keyring).open(
        { workspaceId: this.options.workspaceId, serverId, field },
        envelope,
      ),
    );
  }

  /** Returns the URL the owner must open. One attempt per server is kept. */
  async begin(server: Server & { url: string }, request: ConnectRequest) {
    const { publicOrigin, storage } = this.options;
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const begun = await beginAuthorization({
      ...this.transport(),
      ...request,
      url: server.url,
      state,
      redirectUri: `${publicOrigin}${CALLBACK_PATH}`,
      clientMetadataUrl: `${publicOrigin}${CLIENT_METADATA_PATH}`,
    });
    const now = Date.now();
    const expiresAt = now + FLOW_SECONDS * 1000;
    const flow: Flow = {
      serverId: server.id,
      url: server.url,
      registration: begun.registration,
      issRequired: begun.issRequired,
      verifier: await this.seal(
        server.id,
        "oauth_verifier",
        begun.codeVerifier,
      ),
      clientSecret:
        begun.clientSecret === undefined
          ? undefined
          : await this.seal(
              server.id,
              "oauth_client_secret",
              begun.clientSecret,
            ),
      expiresAt,
    };
    const stale = [...(await storage.list<Flow>({ prefix: FLOW }))]
      .filter(
        ([, other]) => other.serverId === server.id || other.expiresAt <= now,
      )
      .map(([key]) => key);
    if (stale.length) await storage.delete(stale);
    await storage.put(`${FLOW}${await hashApiKey(state)}`, flow);
    return { authorizationUrl: begun.authorizationUrl, expiresAt };
  }

  /** Finishes an attempt. The state works once, whatever happens next. */
  async finish(callback: {
    state: string;
    code: string | undefined;
    iss: string | undefined;
  }): Promise<
    "connected" | "unknown" | "refused" | "moved" | DownstreamOAuthError["code"]
  > {
    const { publicOrigin, storage } = this.options;
    const key = `${FLOW}${await hashApiKey(callback.state)}`;
    const flow = await storage.transaction(async (transaction) => {
      const found = await transaction.get<Flow>(key);
      if (found) await transaction.delete(key);
      return found;
    });
    if (!flow || flow.expiresAt <= Date.now()) return "unknown";
    if (!callback.code) return "refused";
    const { serverId, registration } = flow;
    const clientSecret =
      flow.clientSecret &&
      (await this.open(serverId, "oauth_client_secret", flow.clientSecret));
    let tokens: DownstreamTokens;
    try {
      tokens = await finishAuthorization({
        ...this.transport(),
        registration,
        clientSecret,
        codeVerifier: await this.open(
          serverId,
          "oauth_verifier",
          flow.verifier,
        ),
        redirectUri: `${publicOrigin}${CALLBACK_PATH}`,
        code: callback.code,
        iss: callback.iss,
        issRequired: flow.issRequired,
      });
    } catch (error) {
      if (error instanceof DownstreamOAuthError) return error.code;
      throw error;
    }
    const now = Date.now();
    const sealed = [
      {
        field: "oauth_access",
        ...(await this.seal(serverId, "oauth_access", tokens.access)),
        expiresAt: expiry(tokens, now),
      },
      ...(tokens.refresh === undefined
        ? []
        : [
            {
              field: "oauth_refresh",
              ...(await this.seal(serverId, "oauth_refresh", tokens.refresh)),
            },
          ]),
      ...(flow.clientSecret
        ? [{ field: "oauth_client_secret", ...flow.clientSecret }]
        : []),
    ];
    return this.options.serialize(async () => {
      const repo = this.options.repo();
      const server = await repo.servers.get(serverId);
      if (server?.authKind !== "oauth" || server.url !== flow.url)
        return "moved";
      await repo.oauth.connect(
        serverId,
        { ...registration, connectedAt: now },
        sealed,
      );
      this.cooldown.delete(serverId);
      return "connected";
    });
  }

  /** Replaces the access token the caller saw (`seen` is its `updatedAt`). True when
   * D1 holds a newer one. However many calls ask, one refresh runs per server.
   */
  refresh(serverId: string, seen: number): Promise<boolean> {
    const running = this.refreshing.get(serverId);
    if (running) return running;
    const started = this.refreshOnce(serverId, seen).finally(() =>
      this.refreshing.delete(serverId),
    );
    this.refreshing.set(serverId, started);
    return started;
  }
  private async refreshOnce(serverId: string, seen: number): Promise<boolean> {
    const repo = this.options.repo();
    const [{ secrets }, connection] = await Promise.all([
      repo.secrets.snapshot(serverId),
      repo.oauth.get(serverId),
    ]);
    const stored = (field: string): Secret | undefined =>
      secrets.find((secret) => secret.field === field);
    const access = stored("oauth_access");
    const refresh = stored("oauth_refresh");
    // Someone refreshed, or reconnected, between the caller's read and this one.
    if (access && access.updatedAt !== seen) return true;
    if (!access || !refresh || !connection) return false;
    if ((this.cooldown.get(serverId) ?? 0) > Date.now()) return false;
    const secret = stored("oauth_client_secret");
    const report = (outcome: string) =>
      console.info(
        JSON.stringify({
          event: "oauth.downstream.refresh",
          serverId,
          outcome,
        }),
      );
    try {
      const tokens = await refreshTokens({
        ...this.transport(),
        registration: connection,
        clientSecret:
          secret && (await this.open(serverId, "oauth_client_secret", secret)),
        refreshToken: await this.open(serverId, "oauth_refresh", refresh),
      });
      const now = Math.max(Date.now(), access.updatedAt + 1);
      const stored = await repo.oauth.refresh(
        serverId,
        refresh,
        {
          access: {
            ...(await this.seal(serverId, "oauth_access", tokens.access)),
            expiresAt: expiry(tokens, now),
          },
          refresh: await this.seal(
            serverId,
            "oauth_refresh",
            // The SDK repeats the old token when the server doesn't rotate.
            tokens.refresh ??
              (await this.open(serverId, "oauth_refresh", refresh)),
          ),
        },
        now,
      );
      report(stored ? "refreshed" : "superseded");
      return stored;
    } catch (error) {
      if (
        error instanceof DownstreamOAuthError &&
        error.code === "grant_rejected"
      ) {
        // Retrying can't help. Forget the grant, so the owner sees it is missing.
        await repo.oauth.remove(serverId, refresh);
        report("rejected");
        return false;
      }
      this.cooldown.set(serverId, Date.now() + REFRESH_COOLDOWN_MS);
      report("failed");
      return false;
    }
  }
}
const expiry = (tokens: DownstreamTokens, now: number): number | null =>
  tokens.expiresIn === undefined
    ? null
    : now + Math.min(tokens.expiresIn, 366 * 24 * 60 * 60) * 1000;
const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
