import type { D1Database } from "@cloudflare/workers-types";

export interface CatalogDefinition {
  readonly name: string;
  readonly fingerprint: string;
  readonly definition: string;
}
/** Mirrors `Risk` in @toolyard/core, which this package doesn't depend on. */
export type StoredRisk = "read" | "write" | "destructive" | "money" | "message";
export interface CatalogRow extends CatalogDefinition {
  readonly serverId: string;
  readonly approvedFingerprint: string | null;
  readonly approvedDefinition: string | null;
  /** Set by the owner; null means it is guessed from the annotations. */
  readonly risk: StoredRisk | null;
}
export interface ServerHealth {
  readonly serverId: string;
  readonly failures: number;
  readonly status: "up" | "degraded" | "down";
  readonly openUntil: number;
}
/** Observed definitions kept per tool, newest first. The approved baseline lives
 * in tool_catalog.approved_definition, so pruning history never loses it.
 */
export const TOOL_VERSION_HISTORY = 16;
/** Internal helper; callers obtain this only through the authenticated scope factory.
 * RegistryCoordinator is the sole writer for each workspace. D1 batch commits
 * each snapshot atomically; approvals compare the exact observed fingerprint.
 */
export function registryRepositories(db: D1Database, workspace: string) {
  const statement = (sql: string, ...values: (string | number | null)[]) =>
    db.prepare(sql).bind(...values);
  return {
    async list(serverId?: string): Promise<CatalogRow[]> {
      const result = await statement(
        `SELECT c.server_id AS serverId, c.name, c.fingerprint, c.definition, c.approved_fingerprint AS approvedFingerprint, c.approved_definition AS approvedDefinition, r.risk
        FROM tool_catalog c LEFT JOIN tool_risks r ON r.workspace_id = c.workspace_id AND r.server_id = c.server_id AND r.name = c.name
        WHERE c.workspace_id = ? ${serverId ? "AND c.server_id = ?" : ""} ORDER BY c.server_id, c.name`,
        workspace,
        ...(serverId ? [serverId] : []),
      ).all<CatalogRow>();
      return result.results;
    },
    async sync(
      serverId: string,
      tools: readonly CatalogDefinition[],
      now: number,
    ): Promise<void> {
      if (
        tools.length > 256 ||
        new Set(tools.map((t) => t.name)).size !== tools.length
      )
        throw new Error("invalid_catalog");
      const used = await statement(
        "SELECT count(*) AS count, coalesce(sum(length(CAST(definition AS blob))),0) AS bytes FROM tool_catalog WHERE workspace_id=? AND server_id != ?",
        workspace,
        serverId,
      ).first<{ count: number; bytes: number }>();
      if (
        (used?.count ?? 0) + tools.length > 256 ||
        (used?.bytes ?? 0) +
          tools.reduce(
            (sum, tool) =>
              sum + new TextEncoder().encode(tool.definition).length,
            0,
          ) >
          1024 * 1024
      )
        throw new Error("invalid_catalog");
      const commands = [
        statement(
          "DELETE FROM tool_catalog WHERE workspace_id = ? AND server_id = ? AND name NOT IN (SELECT value FROM json_each(?))",
          workspace,
          serverId,
          JSON.stringify(tools.map((t) => t.name)),
        ),
      ];
      for (const tool of tools) {
        commands.push(
          statement(
            // Re-observing a known fingerprint (for example a revert) makes it the
            // newest entry again, so the prune below keeps it.
            "INSERT INTO tool_versions (workspace_id,server_id,name,fingerprint,definition,observed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,server_id,name,fingerprint) DO UPDATE SET observed_at = excluded.observed_at",
            workspace,
            serverId,
            tool.name,
            tool.fingerprint,
            tool.definition,
            now,
          ),
        );
        commands.push(
          statement(
            `DELETE FROM tool_versions WHERE workspace_id = ? AND server_id = ? AND name = ? AND fingerprint NOT IN (
              SELECT fingerprint FROM tool_versions WHERE workspace_id = ? AND server_id = ? AND name = ?
              ORDER BY observed_at DESC, fingerprint LIMIT ${TOOL_VERSION_HISTORY})`,
            workspace,
            serverId,
            tool.name,
            workspace,
            serverId,
            tool.name,
          ),
        );
        // A changed fingerprint drops approval. approved_definition keeps the last
        // approved text as the review baseline; it is served only while the
        // approved fingerprint still matches the current one.
        commands.push(
          statement(
            `INSERT INTO tool_catalog (workspace_id,server_id,name,fingerprint,definition) VALUES (?,?,?,?,?)
          ON CONFLICT(workspace_id,server_id,name) DO UPDATE SET
          approved_fingerprint = CASE WHEN tool_catalog.fingerprint = excluded.fingerprint THEN tool_catalog.approved_fingerprint ELSE NULL END,
          fingerprint = excluded.fingerprint, definition = excluded.definition`,
            workspace,
            serverId,
            tool.name,
            tool.fingerprint,
            tool.definition,
          ),
        );
      }
      commands.push(
        statement(
          "INSERT INTO server_health (workspace_id,server_id,failures,status,checked_at,open_until) VALUES (?,?,0,'up',?,0) ON CONFLICT(workspace_id,server_id) DO UPDATE SET failures=0,status='up',checked_at=excluded.checked_at,open_until=0",
          workspace,
          serverId,
          now,
        ),
      );
      await db.batch(commands);
    },
    async approve(
      serverId: string,
      name: string,
      fingerprint: string,
    ): Promise<boolean> {
      const result = await statement(
        "UPDATE tool_catalog SET approved_fingerprint = fingerprint, approved_definition = definition WHERE workspace_id = ? AND server_id = ? AND name = ? AND fingerprint = ? AND approved_fingerprint IS NULL",
        workspace,
        serverId,
        name,
        fingerprint,
      ).run();
      return result.meta.changes === 1;
    },
    /** Sets the owner's risk for a tool in the current catalog, or clears it with
     * null. False when the catalog has no such tool.
     */
    async setRisk(
      serverId: string,
      name: string,
      risk: StoredRisk | null,
    ): Promise<boolean> {
      const known = await statement(
        "SELECT 1 AS found FROM tool_catalog WHERE workspace_id=? AND server_id=? AND name=?",
        workspace,
        serverId,
        name,
      ).first();
      if (!known) return false;
      await (risk === null
        ? statement(
            "DELETE FROM tool_risks WHERE workspace_id=? AND server_id=? AND name=?",
            workspace,
            serverId,
            name,
          )
        : statement(
            "INSERT INTO tool_risks (workspace_id,server_id,name,risk) VALUES (?,?,?,?) ON CONFLICT(workspace_id,server_id,name) DO UPDATE SET risk=excluded.risk",
            workspace,
            serverId,
            name,
            risk,
          )
      ).run();
      return true;
    },
    async health(serverId: string): Promise<ServerHealth | null> {
      return statement(
        "SELECT server_id AS serverId,failures,status,open_until AS openUntil FROM server_health WHERE workspace_id=? AND server_id=?",
        workspace,
        serverId,
      ).first();
    },
    /** Every server's health in one read, for catalog assembly. */
    async healthAll(): Promise<ServerHealth[]> {
      return (
        await statement(
          "SELECT server_id AS serverId,failures,status,open_until AS openUntil FROM server_health WHERE workspace_id=?",
          workspace,
        ).all<ServerHealth>()
      ).results;
    },
    /** Observed history for one tool, newest first (at most TOOL_VERSION_HISTORY). */
    async versions(
      serverId: string,
      name: string,
    ): Promise<Array<{ fingerprint: string; observedAt: number }>> {
      return (
        await statement(
          "SELECT fingerprint, observed_at AS observedAt FROM tool_versions WHERE workspace_id=? AND server_id=? AND name=? ORDER BY observed_at DESC, fingerprint",
          workspace,
          serverId,
          name,
        ).all<{ fingerprint: string; observedAt: number }>()
      ).results;
    },
    async failure(serverId: string, now: number): Promise<void> {
      await statement(
        `INSERT INTO server_health (workspace_id,server_id,failures,status,checked_at,open_until) VALUES (?,?,1,'degraded',?,0)
        ON CONFLICT(workspace_id,server_id) DO UPDATE SET failures=server_health.failures+1,
        status=CASE WHEN server_health.failures >= 2 THEN 'down' ELSE 'degraded' END,
        checked_at=excluded.checked_at, open_until=CASE WHEN server_health.failures >= 2 THEN excluded.checked_at+30000 ELSE 0 END`,
        workspace,
        serverId,
        now,
      ).run();
    },
  };
}
