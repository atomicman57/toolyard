import type { repositories, Secret, Server } from "@toolyard/db";
import {
  type DownstreamCredential,
  type PinnedEgress,
  type WatchableDownstream,
  withDownstream,
} from "@toolyard/proxy";
import { type Keyring, vault } from "@toolyard/vault";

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
/** Reports whether a server can authenticate, never the credential itself. */
export function credentialStatus(
  server: Pick<Server, "authKind">,
  fields: readonly Pick<Secret, "field" | "expiresAt">[],
  now: number,
): CredentialStatus {
  if (server.authKind === "none") return "not_required";
  const stored = fields.find((secret) =>
    server.authKind === "header"
      ? secret.field.startsWith(HEADER_FIELD)
      : secret.field === "bearer",
  );
  if (!stored) return "missing";
  return stored.expiresAt !== null && stored.expiresAt <= now
    ? "expired"
    : "set";
}

export interface ConnectionOptions {
  readonly repo: ScopedRepositories;
  readonly workspaceId: string;
  readonly keyring: Keyring;
  readonly egress: PinnedEgress;
  readonly signal: AbortSignal;
}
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
 */
export async function connectServer<T>(
  serverId: string,
  options: ConnectionOptions,
  operation: (connection: Connection) => Promise<T>,
): Promise<T> {
  const { repo, workspaceId, keyring, egress, signal } = options;
  const { server, secrets } = await repo.secrets.snapshot(serverId);
  if (!server?.enabled || server.transport !== "http" || !server.url)
    throw new Error("server_unavailable");
  const url = server.url;
  const run = (credential?: DownstreamCredential, secret?: Secret) =>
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
  const status = credentialStatus(server, secrets, Date.now());
  if (status === "not_required") return run();
  const secret = secrets.find((entry) =>
    server.authKind === "bearer"
      ? entry.field === "bearer"
      : server.authKind === "header" && entry.field.startsWith(HEADER_FIELD),
  );
  if (status !== "set" || !secret) throw new Error("credential_unavailable");
  const bytes = await vault(keyring).open(
    { workspaceId, serverId, field: secret.field },
    secret,
  );
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return await run(
      secret.field === "bearer"
        ? { header: "Authorization", value: `Bearer ${value}` }
        : { header: secret.field.slice(HEADER_FIELD.length), value },
      secret,
    );
  } finally {
    bytes.fill(0);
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
