import type { D1Database } from "@cloudflare/workers-types";
export interface StoredAuditRow {
  sequence: number;
  id: string;
  payload: string;
  previousHash: string;
  hash: string;
}
export function auditRepositories(db: D1Database, workspace: string) {
  const select =
    "SELECT sequence,id,payload,previous_hash AS previousHash,hash FROM audit_events WHERE workspace_id=?";
  return {
    head: () =>
      db
        .prepare(select + " ORDER BY sequence DESC LIMIT 1")
        .bind(workspace)
        .first<StoredAuditRow>(),
    get: (id: string) =>
      db
        .prepare(select + " AND id=?")
        .bind(workspace, id)
        .first<StoredAuditRow>(),
    list: async (after = 0) =>
      (
        await db
          .prepare(select + " AND sequence>? ORDER BY sequence LIMIT 100")
          .bind(workspace, after)
          .all<StoredAuditRow>()
      ).results,
    // Serial writer computes the chain; the conditional insert additionally fails
    // closed if a second writer ever races it. Each statement uses eight bindings.
    append: async (row: StoredAuditRow) => {
      const result = await db
        .prepare(
          "INSERT INTO audit_events (workspace_id,sequence,id,payload,previous_hash,hash) SELECT ?,?,?,?,?,? WHERE coalesce((SELECT max(sequence) FROM audit_events WHERE workspace_id=?),0)=? ON CONFLICT(workspace_id,id) DO NOTHING",
        )
        .bind(
          workspace,
          row.sequence,
          row.id,
          row.payload,
          row.previousHash,
          row.hash,
          workspace,
          row.sequence - 1,
        )
        .run();
      return result.meta.changes === 1;
    },
  };
}
