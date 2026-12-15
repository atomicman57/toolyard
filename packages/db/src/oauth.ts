import type { D1Database } from "@cloudflare/workers-types";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { NewSecret, Secret } from "./index";
import { RepositoryError } from "./index";
import { oauthConnections, secrets } from "./schema";

export type OAuthConnection = Omit<
  typeof oauthConnections.$inferSelect,
  "workspaceId" | "serverId"
>;
type Sealed = Omit<NewSecret, "serverId" | "field">;

/** Downstream OAuth state. Every statement is scoped to the issued workspace. */
export function oauthRepositories(binding: D1Database, workspaceId: string) {
  const db = drizzle(binding);
  const connectionWhere = (serverId: string) =>
    and(
      eq(oauthConnections.workspaceId, workspaceId),
      eq(oauthConnections.serverId, serverId),
    );
  const serverSecrets = (serverId: string) =>
    and(eq(secrets.workspaceId, workspaceId), eq(secrets.serverId, serverId));
  const failed = (code: "read_failed" | "write_failed") => () => {
    throw new RepositoryError(code);
  };
  /** True while the refresh token in D1 is still exactly the one given. */
  const holds = (serverId: string, wrappedDek: Uint8Array<ArrayBuffer>) =>
    sql`exists (select 1 from ${secrets} where ${secrets.workspaceId} = ${workspaceId} and ${secrets.serverId} = ${serverId} and ${secrets.field} = 'oauth_refresh' and ${secrets.wrappedDek} = ${sql.param(wrappedDek, secrets.wrappedDek)})`;
  return {
    get: (serverId: string): Promise<OAuthConnection | undefined> =>
      db
        .select({
          issuer: oauthConnections.issuer,
          tokenEndpoint: oauthConnections.tokenEndpoint,
          tokenAuthMethod: oauthConnections.tokenAuthMethod,
          clientId: oauthConnections.clientId,
          registration: oauthConnections.registration,
          resource: oauthConnections.resource,
          scope: oauthConnections.scope,
          connectedAt: oauthConnections.connectedAt,
        })
        .from(oauthConnections)
        .where(connectionWhere(serverId))
        .get()
        .catch(failed("read_failed")),
    /** Replaces a server's connection and everything stored for it, in one batch. */
    connect: async (
      serverId: string,
      connection: OAuthConnection,
      sealed: readonly Omit<NewSecret, "serverId">[],
    ): Promise<void> => {
      await db
        .batch([
          db.delete(secrets).where(serverSecrets(serverId)),
          db.delete(oauthConnections).where(connectionWhere(serverId)),
          db
            .insert(oauthConnections)
            .values({ ...connection, workspaceId, serverId }),
          ...sealed.map((secret) =>
            db.insert(secrets).values({
              ...secret,
              workspaceId,
              serverId,
              updatedAt: connection.connectedAt,
            }),
          ),
        ])
        .catch(failed("write_failed"));
    },
    /** Stores refreshed tokens only if the refresh token they came from is still the
     * current one. A refresh runs outside the registry's write queue, so the owner
     * may have moved, reconnected or removed the server meanwhile; its result must
     * then be dropped, or an old host's token would be stored for the new one.
     */
    refresh: async (
      serverId: string,
      previous: Pick<Secret, "wrappedDek">,
      next: { access: Sealed; refresh: Sealed },
      updatedAt: number,
    ): Promise<boolean> => {
      const set = (sealed: Sealed) => ({
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        wrappedDek: sealed.wrappedDek,
        wrapIv: sealed.wrapIv,
        keyVersion: sealed.keyVersion,
        expiresAt: sealed.expiresAt ?? null,
        updatedAt,
        rotatedAt: null,
      });
      const [updated] = await db
        .batch([
          db
            .update(secrets)
            .set(set(next.access))
            .where(
              and(
                serverSecrets(serverId),
                eq(secrets.field, "oauth_access"),
                holds(serverId, previous.wrappedDek),
              ),
            )
            .returning({ field: secrets.field }),
          db
            .update(secrets)
            .set(set(next.refresh))
            .where(
              and(
                serverSecrets(serverId),
                eq(secrets.field, "oauth_refresh"),
                eq(secrets.wrappedDek, previous.wrappedDek),
              ),
            ),
        ])
        .catch(failed("write_failed"));
      return updated.length === 1;
    },
    /** Forgets a connection. With `previous`, only if that refresh token is still the
     * current one, for a grant the authorization server has just rejected.
     */
    remove: async (
      serverId: string,
      previous?: Pick<Secret, "wrappedDek">,
    ): Promise<void> => {
      const current = previous
        ? holds(serverId, previous.wrappedDek)
        : undefined;
      await db
        .batch([
          // The connection goes first: deleting the secrets ends the condition.
          db
            .delete(oauthConnections)
            .where(and(connectionWhere(serverId), current)),
          db.delete(secrets).where(and(serverSecrets(serverId), current)),
        ])
        .catch(failed("write_failed"));
    },
  };
}
