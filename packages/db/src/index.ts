import { auditRepositories } from "./audit";
import { deviceRepositories } from "./devices";
import { passkeyRepositories } from "./passkeys";

import { profileRepositories } from "./profiles";

export type { StoredRule } from "./profiles";
export { InvalidMembershipError, LIMITS } from "./profiles";

import { oauthRepositories } from "./oauth";

export type { OAuthConnection } from "./oauth";

import { registryRepositories } from "./registry";

export type {
  CatalogDefinition,
  CatalogRow,
  ServerHealth,
  StoredRisk,
} from "./registry";
export { TOOL_VERSION_HISTORY } from "./registry";

import type { D1Database } from "@cloudflare/workers-types";
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  agentKeyEvents,
  agentProfiles,
  agents,
  oauthConnections,
  ownerSessions,
  secrets,
  serverHealth,
  servers,
  toolCatalog,
  toolRisks,
  workspaces,
} from "./schema";
import { sameOrigin, validServerUrl } from "./url";

export { sameOrigin } from "./url";

const issuedScopes = new WeakSet<WorkspaceScope>();
const scopeBrand: unique symbol = Symbol("WorkspaceScope");
/** Construct only from a verified admin session or authenticated agent, never request data. */
export interface WorkspaceScope {
  readonly workspaceId: string;
  readonly [scopeBrand]: true;
}
export function workspaceScope(workspaceId: string): WorkspaceScope {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId))
    throw new RepositoryError("invalid_scope");
  const scope = Object.freeze({ workspaceId, [scopeBrand]: true as const });
  issuedScopes.add(scope);
  return scope;
}
export class RepositoryError extends Error {
  constructor(
    readonly code:
      | "invalid_scope"
      | "invalid_workspace_name"
      | "write_failed"
      | "read_failed"
      | "not_found",
  ) {
    super(`Repository operation failed: ${code}`);
    this.name = "RepositoryError";
  }
}
export type Server = typeof servers.$inferSelect;
export type NewServer = Omit<typeof servers.$inferInsert, "workspaceId">;
export type Secret = typeof secrets.$inferSelect;
export type NewSecret = Omit<
  typeof secrets.$inferInsert,
  "workspaceId" | "updatedAt" | "rotatedAt"
>;

/** Trusted provisioning only; deliberately separate from workspace-scoped request repositories. */
export async function provisionWorkspace(
  binding: D1Database,
  id: string,
  name: string,
): Promise<void> {
  const scope = workspaceScope(id);
  if (!name.trim() || name.length > 128)
    throw new RepositoryError("invalid_workspace_name");
  try {
    await drizzle(binding)
      .insert(workspaces)
      .values({ id: scope.workspaceId, name });
  } catch {
    throw new RepositoryError("write_failed");
  }
}

/** No database handle or unscoped query builder escapes this factory. */
export function repositories(binding: D1Database, scope: WorkspaceScope) {
  if (!issuedScopes.has(scope)) throw new RepositoryError("invalid_scope");
  const db = drizzle(binding);
  const workspaceId = scope.workspaceId;
  const serverWhere = (id: string) =>
    and(eq(servers.workspaceId, workspaceId), eq(servers.id, id));
  const secretWhere = (serverId: string, field: string) =>
    and(
      eq(secrets.workspaceId, workspaceId),
      eq(secrets.serverId, serverId),
      eq(secrets.field, field),
    );
  async function read<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new RepositoryError("read_failed");
    }
  }
  async function write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new RepositoryError("write_failed");
    }
  }
  /** Key lifecycle change on an active agent plus its audit event, in one batch.
   * The update itself is the active check; the event follows only if it landed.
   *
   * Statement order is load-bearing. SQLite's changes() reports the rows touched
   * by the most recently completed INSERT, UPDATE or DELETE on the connection, and
   * a D1 batch runs its statements in order on one connection inside one
   * transaction. The event insert must therefore stay directly after the guarded
   * update: any write placed between them would be what changes() counts, and the
   * audit trail would gain phantom events or lose real ones without an error.
   */
  function changeKey(
    id: string,
    now: number,
    event: "rotated" | "revoked",
    set: { keyHash: string; keyPrefix: string } | { revokedAt: number },
  ): Promise<boolean> {
    return write(async () => {
      const active = and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.id, id),
        isNull(agents.revokedAt),
      );
      // One atomic batch. The event is copied from the agent row only if the
      // guarded update just changed it (changes() reports the statement before),
      // so a key that a concurrent request revoked or rotated first gets no
      // phantom audit entry. The prefix read is the row's post-update value.
      const [changed] = await db.batch([
        db.update(agents).set(set).where(active).returning({ id: agents.id }),
        db.insert(agentKeyEvents).select(
          db
            .select({
              workspaceId: agents.workspaceId,
              id: sql<string>`${crypto.randomUUID()}`.as("id"),
              agentId: agents.id,
              event: sql<typeof event>`${event}`.as("event"),
              keyPrefix: agents.keyPrefix,
              at: sql<number>`${now}`.as("at"),
            })
            .from(agents)
            .where(
              and(
                eq(agents.workspaceId, workspaceId),
                eq(agents.id, id),
                sql`changes() = 1`,
              ),
            ),
        ),
        // Runs after the event so changes() above still refers to the update. A
        // revoked agent can never be granted profiles again, so its grants go now.
        db
          .delete(agentProfiles)
          .where(
            and(
              eq(agentProfiles.workspaceId, workspaceId),
              eq(agentProfiles.agentId, id),
              sql`exists (select 1 from ${agents} where ${agents.workspaceId} = ${workspaceId} and ${agents.id} = ${id} and ${agents.revokedAt} is not null)`,
            ),
          ),
      ]);
      return changed.length === 1;
    });
  }
  return {
    audit: auditRepositories(binding, scope.workspaceId),
    devices: deviceRepositories(binding, scope.workspaceId),
    passkeys: passkeyRepositories(binding, scope.workspaceId),
    ownerSessions: {
      remove: (idHash: string) =>
        write(async () => {
          await db
            .delete(ownerSessions)
            .where(
              and(
                eq(ownerSessions.workspaceId, workspaceId),
                eq(ownerSessions.idHash, idHash),
              ),
            );
        }),
      /** Stores a session and drops the workspace's expired ones. */
      create: (
        session: { idHash: string; credentialId: string; expiresAt: number },
        now: number,
      ): Promise<void> =>
        write(async () => {
          await db.batch([
            db
              .delete(ownerSessions)
              .where(
                and(
                  eq(ownerSessions.workspaceId, workspaceId),
                  lte(ownerSessions.expiresAt, now),
                ),
              ),
            db.insert(ownerSessions).values({ ...session, workspaceId }),
          ]);
        }),
      /** Whether this session was opened with this owner token and is unexpired. */
      active: (
        idHash: string,
        credentialId: string,
        now: number,
      ): Promise<boolean> =>
        read(
          async () =>
            (await db
              .select({ idHash: ownerSessions.idHash })
              .from(ownerSessions)
              .where(
                and(
                  eq(ownerSessions.workspaceId, workspaceId),
                  eq(ownerSessions.idHash, idHash),
                  eq(ownerSessions.credentialId, credentialId),
                  gt(ownerSessions.expiresAt, now),
                ),
              )
              .get()) !== undefined,
        ),
    },
    oauth: oauthRepositories(binding, workspaceId),
    profiles: profileRepositories(binding, workspaceId),
    catalog: registryRepositories(binding, workspaceId),
    agents: {
      list: () =>
        read(() =>
          db
            .select({
              id: agents.id,
              name: agents.name,
              keyPrefix: agents.keyPrefix,
              createdAt: agents.createdAt,
              revokedAt: agents.revokedAt,
            })
            .from(agents)
            .where(eq(agents.workspaceId, workspaceId))
            .orderBy(asc(agents.id)),
        ),
      /** Agents counted against the workspace budget: issued and not revoked. */
      countActive: (): Promise<number> =>
        read(async () => {
          const [row] = await db
            .select({ count: sql<number>`count(*)` })
            .from(agents)
            .where(
              and(
                eq(agents.workspaceId, workspaceId),
                isNull(agents.revokedAt),
              ),
            );
          return row?.count ?? 0;
        }),
      /** Revokes an active agent once. False when it is missing or already
       * revoked, so a repeated revoke is visible to the caller rather than
       * silently moving the revocation time. The agent row and its audit event
       * commit together.
       */
      revoke: (id: string, now: number): Promise<boolean> =>
        changeKey(id, now, "revoked", { revokedAt: now }),
      /** Replaces an active agent's key hash and prefix, so the previous key stops
       * authenticating on the next request. False for missing or revoked agents.
       */
      rotate: (
        id: string,
        key: { keyHash: string; keyPrefix: string },
        now: number,
      ): Promise<boolean> => changeKey(id, now, "rotated", key),
      /** Deletes up to `limit` agents revoked at or before `cutoff`, oldest first,
       * with their key events and memberships (composite foreign keys cascade).
       * Active agents are never eligible. Returns how many were removed, so a
       * caller can tell whether another batch is waiting.
       */
      purgeRevoked: (cutoff: number, limit: number): Promise<number> =>
        write(
          async () =>
            (
              await db
                .delete(agents)
                .where(
                  and(
                    eq(agents.workspaceId, workspaceId),
                    sql`${agents.id} in (select ${agents.id} from ${agents} where ${agents.workspaceId} = ${workspaceId} and ${agents.revokedAt} is not null and ${agents.revokedAt} <= ${cutoff} order by ${agents.revokedAt}, ${agents.id} limit ${limit})`,
                  ),
                )
                .returning({ id: agents.id })
            ).length,
        ),
      /** Key lifecycle events for one agent, oldest first. */
      events: (id: string) =>
        read(() =>
          db
            .select({
              event: agentKeyEvents.event,
              keyPrefix: agentKeyEvents.keyPrefix,
              at: agentKeyEvents.at,
            })
            .from(agentKeyEvents)
            .where(
              and(
                eq(agentKeyEvents.workspaceId, workspaceId),
                eq(agentKeyEvents.agentId, id),
              ),
            )
            .orderBy(asc(agentKeyEvents.at), asc(agentKeyEvents.id)),
        ),
      get: (id: string) =>
        read(() =>
          db
            .select()
            .from(agents)
            .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, id)))
            .get(),
        ),
      /** Agents that exist and are not revoked, among `ids`, in one read. The ids
       * travel as a single JSON parameter: D1 caps a statement at 100 bound
       * parameters, and a workspace can hold more listeners than that.
       */
      active: (ids: readonly string[]): Promise<Set<string>> =>
        read(async () =>
          ids.length
            ? new Set(
                (
                  await db
                    .select({ id: agents.id })
                    .from(agents)
                    .where(
                      and(
                        eq(agents.workspaceId, workspaceId),
                        sql`${agents.id} in (select value from json_each(${JSON.stringify([...new Set(ids)])}))`,
                        isNull(agents.revokedAt),
                      ),
                    )
                ).map(({ id }) => id),
              )
            : new Set<string>(),
        ),
      create: (
        input: Omit<typeof agents.$inferInsert, "workspaceId">,
      ): Promise<void> =>
        write(async () => {
          await db.batch([
            db.insert(agents).values({ ...input, workspaceId }),
            db.insert(agentKeyEvents).values({
              workspaceId,
              id: crypto.randomUUID(),
              agentId: input.id,
              event: "issued",
              keyPrefix: input.keyPrefix,
              at: input.createdAt,
            }),
          ]);
        }),
      authenticate: (
        keyHash: string,
      ): Promise<typeof agents.$inferSelect | undefined> =>
        read(async () => {
          const agent = await db
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.workspaceId, workspaceId),
                eq(agents.keyHash, keyHash),
              ),
            )
            .get();
          return agent?.revokedAt === null ? agent : undefined;
        }),
    },
    servers: {
      list: (): Promise<Server[]> =>
        read(() =>
          db
            .select()
            .from(servers)
            .where(eq(servers.workspaceId, workspaceId))
            .orderBy(asc(servers.slug)),
        ),
      get: (id: string): Promise<Server | undefined> =>
        read(() => db.select().from(servers).where(serverWhere(id)).get()),
      create: (input: NewServer): Promise<void> =>
        write(async () => {
          if (input.url != null && !validServerUrl(input.url))
            throw new RepositoryError("write_failed");
          await db.insert(servers).values({ ...input, workspaceId });
        }),
      /** Writes only the supplied fields. The URL being written is validated, and so
       * is the stored URL when this update enables the server; renaming or disabling
       * a legacy row with an unsafe URL stays possible so it can be taken offline.
       * Any URL change clears the server's catalog and health in the same batch, and
       * a change of origin also deletes its secrets, so a credential issued for one
       * host is never sent to another. The write is a compare-and-swap on the URL
       * read here: a concurrent endpoint change makes it return false.
       */
      update: (
        id: string,
        input: Partial<Omit<NewServer, "id" | "createdAt">>,
      ): Promise<boolean> =>
        write(async () => {
          const current = await db
            .select()
            .from(servers)
            .where(serverWhere(id))
            .get();
          if (!current) return false;
          const url = input.url !== undefined ? input.url : current.url;
          if (
            (input.url !== undefined || input.enabled === true) &&
            url != null &&
            !validServerUrl(url)
          )
            throw new RepositoryError("write_failed");
          const changes = Object.fromEntries(
            Object.entries(input).filter(([, value]) => value !== undefined),
          ) as typeof input;
          if (!Object.keys(changes).length) return true;
          const unchanged = and(
            serverWhere(id),
            current.url === null
              ? isNull(servers.url)
              : eq(servers.url, current.url),
          );
          const update = db
            .update(servers)
            .set(changes)
            .where(unchanged)
            .returning({ id: servers.id });
          if (input.url === undefined || input.url === current.url)
            return (await update).length === 1;
          // Dependent rows go only if the guarded update landed on this URL.
          const moved = sql`exists (select 1 from ${servers} where ${servers.workspaceId} = ${workspaceId} and ${servers.id} = ${id} and ${servers.url} is ${url})`;
          const [updated] = await db.batch([
            update,
            db
              .delete(toolCatalog)
              .where(
                and(
                  eq(toolCatalog.workspaceId, workspaceId),
                  eq(toolCatalog.serverId, id),
                  moved,
                ),
              ),
            // A classification of the old endpoint's tools says nothing about the
            // new one, and "read" would be too generous.
            db
              .delete(toolRisks)
              .where(
                and(
                  eq(toolRisks.workspaceId, workspaceId),
                  eq(toolRisks.serverId, id),
                  moved,
                ),
              ),
            db
              .delete(serverHealth)
              .where(
                and(
                  eq(serverHealth.workspaceId, workspaceId),
                  eq(serverHealth.serverId, id),
                  moved,
                ),
              ),
            ...(sameOrigin(current.url, url)
              ? []
              : [
                  db
                    .delete(secrets)
                    .where(
                      and(
                        eq(secrets.workspaceId, workspaceId),
                        eq(secrets.serverId, id),
                        moved,
                      ),
                    ),
                  db
                    .delete(oauthConnections)
                    .where(
                      and(
                        eq(oauthConnections.workspaceId, workspaceId),
                        eq(oauthConnections.serverId, id),
                        moved,
                      ),
                    ),
                ]),
          ]);
          return updated.length === 1;
        }),
      /** Enabling validates the stored URL; disabling never does, so an unsafe
       * legacy row can always be switched off.
       */
      setEnabled: (id: string, enabled: boolean): Promise<boolean> =>
        write(async () => {
          if (enabled) {
            const current = await db
              .select({ url: servers.url })
              .from(servers)
              .where(serverWhere(id))
              .get();
            if (!current) return false;
            if (current.url != null && !validServerUrl(current.url))
              throw new RepositoryError("write_failed");
          }
          return (
            (
              await db
                .update(servers)
                .set({ enabled })
                .where(serverWhere(id))
                .returning({ id: servers.id })
            ).length === 1
          );
        }),
      remove: (id: string): Promise<boolean> =>
        write(
          async () =>
            (
              await db
                .delete(servers)
                .where(serverWhere(id))
                .returning({ id: servers.id })
            ).length === 1,
        ),
    },
    secrets: {
      get: (serverId: string, field: string): Promise<Secret | undefined> =>
        read(() =>
          db.select().from(secrets).where(secretWhere(serverId, field)).get(),
        ),
      /** Every server's secret fields, without their contents, in one read. */
      fields: (): Promise<
        Array<Pick<Secret, "serverId" | "field" | "expiresAt">>
      > =>
        read(() =>
          db
            .select({
              serverId: secrets.serverId,
              field: secrets.field,
              expiresAt: secrets.expiresAt,
            })
            .from(secrets)
            .where(eq(secrets.workspaceId, workspaceId)),
        ),
      /** A server and its secrets as they stood at one moment. D1 runs a batch in
       * one transaction, so an endpoint change can't separate the two reads.
       */
      snapshot: (
        serverId: string,
      ): Promise<{ server: Server | undefined; secrets: Secret[] }> =>
        read(async () => {
          const [found, stored] = await db.batch([
            db.select().from(servers).where(serverWhere(serverId)),
            db
              .select()
              .from(secrets)
              .where(
                and(
                  eq(secrets.workspaceId, workspaceId),
                  eq(secrets.serverId, serverId),
                ),
              ),
          ]);
          return { server: found[0], secrets: stored };
        }),
      /** Replaces everything stored for a server in one batch, so a credential
       * under an old header name never lingers beside the new one. An empty list
       * clears the server.
       */
      replace: (
        serverId: string,
        input: readonly Omit<NewSecret, "serverId">[],
        updatedAt: number,
      ): Promise<void> =>
        write(async () => {
          const clear = db
            .delete(secrets)
            .where(
              and(
                eq(secrets.workspaceId, workspaceId),
                eq(secrets.serverId, serverId),
              ),
            );
          await db.batch([
            clear,
            ...input.map((secret) =>
              db
                .insert(secrets)
                .values({ ...secret, workspaceId, serverId, updatedAt }),
            ),
          ]);
        }),
      put: (input: NewSecret, updatedAt: number): Promise<void> =>
        write(async () => {
          // The composite FK rejects a server from another workspace even on writes.
          await db
            .insert(secrets)
            .values({ ...input, workspaceId, updatedAt })
            .onConflictDoUpdate({
              target: [secrets.workspaceId, secrets.serverId, secrets.field],
              set: {
                ciphertext: input.ciphertext,
                iv: input.iv,
                wrappedDek: input.wrappedDek,
                wrapIv: input.wrapIv,
                keyVersion: input.keyVersion,
                expiresAt: input.expiresAt ?? null,
                updatedAt,
                rotatedAt: null,
              },
            });
        }),
      remove: (serverId: string, field: string): Promise<boolean> =>
        write(
          async () =>
            (
              await db
                .delete(secrets)
                .where(secretWhere(serverId, field))
                .returning({ field: secrets.field })
            ).length === 1,
        ),
      /** Compare-and-swap prevents a rotation racing a credential refresh from overwriting it.
       * `next.keyVersion` may equal the previous version: re-wrapping under the same
       * KEK with a fresh IV is allowed (for example to repair a row). Only a
       * downgrade to an older KEK is rejected.
       */
      rewrap: (
        serverId: string,
        field: string,
        previous: Pick<Secret, "wrappedDek" | "keyVersion">,
        next: Pick<Secret, "wrappedDek" | "wrapIv" | "keyVersion">,
        rotatedAt: number = Date.now(),
      ): Promise<boolean> =>
        write(async () => {
          if (
            !Number.isSafeInteger(next.keyVersion) ||
            next.keyVersion < previous.keyVersion
          )
            throw new RepositoryError("write_failed");
          return (
            (
              await db
                .update(secrets)
                .set({
                  wrappedDek: next.wrappedDek,
                  wrapIv: next.wrapIv,
                  keyVersion: next.keyVersion,
                  rotatedAt,
                })
                .where(
                  and(
                    secretWhere(serverId, field),
                    eq(secrets.keyVersion, previous.keyVersion),
                    eq(secrets.wrappedDek, previous.wrappedDek),
                  ),
                )
                .returning({ field: secrets.field })
            ).length === 1
          );
        }),
    },
  };
}

/** DEMO ONLY. Deletes a whole workspace at once, its audit journal included, and no
 * backup or undo exists. Only the synthetic demo may call it, for rooms that expire
 * within the hour; production has no route that does (tests/demo-boundary.test.ts).
 * It lives here because SQL belongs to packages/db. Fixed table names, children first,
 * one scoped parameter per statement, so the batch stays below D1's limit.
 */
export async function removeWorkspace(
  binding: D1Database,
  scope: WorkspaceScope,
): Promise<void> {
  if (!issuedScopes.has(scope)) throw new RepositoryError("invalid_scope");
  const children = [
    "owner_challenges",
    "owner_passkeys",
    "owner_sessions",
    "agent_key_events",
    "agent_profiles",
    "profile_rules",
    "profiles",
    "agents",
    "oauth_connections",
    "secrets",
    "tool_risks",
    "tool_catalog",
    "tool_versions",
    "server_health",
    "servers",
    "devices",
    "audit_events",
  ];
  await binding.batch([
    ...children.map((table) =>
      binding
        .prepare(`DELETE FROM ${table} WHERE workspace_id = ?`)
        .bind(scope.workspaceId),
    ),
    binding
      .prepare("DELETE FROM workspaces WHERE id = ?")
      .bind(scope.workspaceId),
  ]);
}
export async function workspaceExists(
  binding: D1Database,
  scope: WorkspaceScope,
): Promise<boolean> {
  if (!issuedScopes.has(scope)) throw new RepositoryError("invalid_scope");
  return (
    (await binding
      .prepare("SELECT id FROM workspaces WHERE id = ?")
      .bind(scope.workspaceId)
      .first()) !== null
  );
}
