import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import type { repositories, Secret, Server } from "@toolyard/db";
import {
  type DownstreamCredential,
  DownstreamError,
  type PinnedEgress,
  type WatchableDownstream,
  withDownstream,
} from "@toolyard/proxy";
import { type Keyring, vault } from "@toolyard/vault";
import { withConnector } from "./connectors";

type ScopedRepositories = ReturnType<typeof repositories>;
const HEADER_FIELD = "header:";
/** Well under the pinned client's 16 KiB request head. */
export const MAX_CREDENTIAL_LENGTH = 4096;
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Headers that frame the request, route it, or that the MCP transport owns. A
 * credential stored under one would corrupt requests or impersonate a proxy.
 */
const RESERVED =
  /^(?:host|connection|keep-alive|te|trailer|transfer-encoding|upgrade|expect|accept|accept-.*|content-.*|cookie|origin|user-agent|forwarded|x-forwarded-.*|via|proxy-.*|sec-.*|cf-.*|mcp-.*|last-event-id|traceparent|tracestate)$/i;

/** A header value as HTTP allows it, with no edge whitespace that a peer would trim. */
const validValue = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_CREDENTIAL_LENGTH &&
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value);

export interface StaticCredential {
  readonly field: string;
  readonly value: string;
}
/** Parses an admin's credential body for a server's auth kind. Undefined means the
 * body doesn't fit; kinds without a static credential never accept one.
 */
export function staticCredential(
  authKind: Server["authKind"],
  body: unknown,
): StaticCredential | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return undefined;
  const { value, header, ...extra } = body as Record<string, unknown>;
  if (Object.keys(extra).length || !validValue(value)) return undefined;
  if (authKind === "bearer")
    return header === undefined && !value.includes(" ")
      ? { field: "bearer", value }
      : undefined;
  if (authKind === "header")
    return typeof header === "string" &&
      TOKEN.test(header) &&
      !RESERVED.test(header)
      ? { field: `${HEADER_FIELD}${header.toLowerCase()}`, value }
      : undefined;
  return undefined;
}

export type CredentialStatus = "not_required" | "missing" | "expired" | "set";
const storedField = (authKind: Server["authKind"]) => (field: string) =>
  authKind === "header"
    ? field.startsWith(HEADER_FIELD)
    : field === (authKind === "oauth" ? "oauth_access" : "bearer");
/** Reports whether a server can authenticate, never the credential itself. */
export function credentialStatus(
  server: Pick<Server, "authKind">,
  fields: readonly Pick<Secret, "field" | "expiresAt">[],
  now: number,
): CredentialStatus {
  if (server.authKind === "none") return "not_required";
  const matches = storedField(server.authKind);
  const stored = fields.find((secret) => matches(secret.field));
  if (!stored) return "missing";
  // An expired access token renews itself while there is a refresh token.
  if (fields.some((secret) => secret.field === "oauth_refresh")) return "set";
  return stored.expiresAt !== null && stored.expiresAt <= now
    ? "expired"
    : "set";
}

export interface ConnectionOptions {
  readonly connectors?: DurableObjectNamespace;
  readonly repo: ScopedRepositories;
  readonly workspaceId: string;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  readonly signal: AbortSignal;
  /** Asks the registry object for a newer access token than the one last updated at
   * `seen`. True once D1 holds one.
   */
  readonly refresh: (serverId: string, seen: number) => Promise<boolean>;
}
/** Refresh this long before expiry, so a token doesn't die on its way there. */
const REFRESH_MARGIN_MS = 30_000;
export interface Connection {
  readonly remote: WatchableDownstream;
  /** The endpoint the credential was read with; may be newer than the caller's. */
  readonly server: Server;
  /** Changes whenever the endpoint or its credential does. Safe as a cache key. */
  readonly version: string;
}
/** Opens one authenticated connection to a registered server.
 *
 * The endpoint and its secrets come from a single read. Reading them apart would
 * let an endpoint change land in between, and send the new host's credential to
 * the old one.
 *
 * For OAuth servers, `operation` runs a second time if the server answered 401 and a
 * newer token could be had. A 401 means the request was refused, not performed.
 */
export async function connectServer<T>(
  serverId: string,
  options: ConnectionOptions,
  operation: (connection: Connection) => Promise<T>,
): Promise<T> {
  const { repo, workspaceId, keyring, egress, signal } = options;
  const selected = await repo.servers.get(serverId);
  if (selected?.transport === "connector") {
    if (!selected.enabled || !selected.connectorId || !options.connectors)
      throw new Error("Connector unavailable");
    return withConnector(
      options.connectors,
      workspaceId,
      selected.connectorId,
      serverId,
      signal,
      (remote) =>
        operation({
          remote,
          server: selected,
          version: JSON.stringify([selected.id, selected.connectorId]),
        }),
    );
  }
  async function load() {
    const { server, secrets } = await repo.secrets.snapshot(serverId);
    if (!server?.enabled || server.transport !== "http" || !server.url)
      throw new Error("server_unavailable");
    const matches = storedField(server.authKind);
    return {
      server,
      url: server.url,
      secret:
        server.authKind === "none"
          ? undefined
          : secrets.find((entry) => matches(entry.field)),
    };
  }
  async function attempt({
    server,
    url,
    secret,
  }: Awaited<ReturnType<typeof load>>): Promise<T> {
    const run = (credential?: DownstreamCredential) =>
      withDownstream(
        { url, signal, egress, ...(credential ? { credential } : {}) },
        (remote) =>
          operation({
            remote,
            server,
            version: JSON.stringify([
              server.id,
              url,
              secret?.keyVersion ?? null,
              secret?.updatedAt ?? null,
            ]),
          }),
      );
    if (server.authKind === "none") return run();
    if (
      !secret ||
      (secret.expiresAt !== null && secret.expiresAt <= Date.now())
    )
      throw new Error("credential_unavailable");
    const bytes = await vault(keyring).open(
      { workspaceId, serverId, field: secret.field },
      secret,
    );
    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return await run(
        server.authKind === "header"
          ? { header: secret.field.slice(HEADER_FIELD.length), value }
          : { header: "Authorization", value: `Bearer ${value}` },
      );
    } finally {
      bytes.fill(0);
    }
  }
  let loaded = await load();
  const { secret } = loaded;
  if (loaded.server.authKind !== "oauth" || !secret) return attempt(loaded);
  let refreshed = false;
  if (
    secret.expiresAt !== null &&
    secret.expiresAt - REFRESH_MARGIN_MS <= Date.now()
  ) {
    refreshed = await options.refresh(serverId, secret.updatedAt);
    // If that failed, the current token may still have a few seconds in it.
    if (refreshed) loaded = await load();
  }
  try {
    return await attempt(loaded);
  } catch (error) {
    if (
      refreshed ||
      !(error instanceof DownstreamError) ||
      error.code !== "unauthorized" ||
      !(await options.refresh(serverId, secret.updatedAt))
    )
      throw error;
    return attempt(await load());
  }
}

/** Encrypts a credential for exactly this workspace, server and field. */
export async function sealCredential(
  keyring: Keyring,
  workspaceId: string,
  serverId: string,
  credential: StaticCredential,
) {
  const bytes = new TextEncoder().encode(credential.value);
  try {
    return {
      serverId,
      field: credential.field,
      ...(await vault(keyring).seal(
        { workspaceId, serverId, field: credential.field },
        bytes,
      )),
    };
  } finally {
    bytes.fill(0);
  }
}
