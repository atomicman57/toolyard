import type { D1Database } from "@cloudflare/workers-types";

export interface CatalogDefinition {
  readonly name: string;
  readonly fingerprint: string;
  readonly definition: string;
}
export interface CatalogRow extends CatalogDefinition {
  readonly serverId: string;
  readonly approvedFingerprint: string | null;
  readonly approvedDefinition: string | null;
  readonly present: number;
}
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
        `SELECT server_id AS serverId, name, fingerprint, definition, approved_fingerprint AS approvedFingerprint, approved_definition AS approvedDefinition, present FROM tool_catalog WHERE workspace_id = ? ${serverId ? "AND server_id = ?" : ""} ORDER BY server_id, name`,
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
            "INSERT INTO tool_versions (workspace_id,server_id,name,fingerprint,definition,observed_at) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING",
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
            `INSERT INTO tool_catalog (workspace_id,server_id,name,fingerprint,definition,present) VALUES (?,?,?,?,?,1)
          ON CONFLICT(workspace_id,server_id,name) DO UPDATE SET
          approved_fingerprint = CASE WHEN tool_catalog.fingerprint = excluded.fingerprint AND tool_catalog.present = 1 THEN tool_catalog.approved_fingerprint ELSE NULL END,
          fingerprint = excluded.fingerprint, definition = excluded.definition, present = 1`,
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
        "UPDATE tool_catalog SET approved_fingerprint = fingerprint, approved_definition = definition WHERE workspace_id = ? AND server_id = ? AND name = ? AND fingerprint = ? AND present = 1 AND approved_fingerprint IS NULL",
        workspace,
        serverId,
        name,
        fingerprint,
      ).run();
      return result.meta.changes === 1;
    },
    async health(
      serverId: string,
    ): Promise<{ failures: number; status: string; openUntil: number } | null> {
      return statement(
        "SELECT failures,status,open_until AS openUntil FROM server_health WHERE workspace_id=? AND server_id=?",
        workspace,
        serverId,
      ).first();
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
