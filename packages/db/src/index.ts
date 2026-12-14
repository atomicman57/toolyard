import { profileRepositories } from "./profiles";

export type { StoredRule } from "./profiles";

import { registryRepositories } from "./registry";

export type { CatalogDefinition, CatalogRow } from "./registry";

import type { D1Database } from "@cloudflare/workers-types";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { agents, secrets, servers, workspaces } from "./schema";
import { validServerUrl } from "./url";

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
  return {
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
      revoke: (id: string, now: number) =>
        write(
          async () =>
            (
              await db
                .update(agents)
                .set({ revokedAt: now })
                .where(
                  and(eq(agents.workspaceId, workspaceId), eq(agents.id, id)),
                )
                .returning({ id: agents.id })
            ).length === 1,
        ),
      get: (id: string) =>
        read(() =>
          db
            .select()
            .from(agents)
            .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, id)))
            .get(),
        ),
      create: (
        input: Omit<typeof agents.$inferInsert, "workspaceId">,
      ): Promise<void> =>
        write(async () => {
          await db.insert(agents).values({ ...input, workspaceId });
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
          const next = { ...current, ...input };
          if (next.url != null && !validServerUrl(next.url))
            throw new RepositoryError("write_failed");
          return (
            (
              await db
                .update(servers)
                .set({
                  slug: next.slug,
                  displayName: next.displayName,
                  transport: next.transport,
                  url: next.url,
                  connectorId: next.connectorId,
                  authKind: next.authKind,
                  enabled: next.enabled,
                })
                .where(serverWhere(id))
                .returning({ id: servers.id })
            ).length === 1
          );
        }),
      setEnabled: (id: string, enabled: boolean): Promise<boolean> =>
        write(async () => {
          const current = await db
            .select()
            .from(servers)
            .where(serverWhere(id))
            .get();
          if (!current) return false;
          if (current.url != null && !validServerUrl(current.url))
            throw new RepositoryError("write_failed");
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
      /** Compare-and-swap prevents a rotation racing a credential refresh from overwriting it. */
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
