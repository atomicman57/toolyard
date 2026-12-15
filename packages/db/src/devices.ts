import type { D1Database } from "@cloudflare/workers-types";
export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  revokedAt: number | null;
}
export function deviceRepositories(db: D1Database, workspace: string) {
  return {
    get: (id: string) =>
      db
        .prepare(
          "SELECT id,name,token_hash AS tokenHash,revoked_at AS revokedAt FROM devices WHERE workspace_id=? AND id=?",
        )
        .bind(workspace, id)
        .first<Device>(),
    list: async () =>
      (
        await db
          .prepare(
            "SELECT id,name,revoked_at AS revokedAt FROM devices WHERE workspace_id=? ORDER BY id LIMIT 100",
          )
          .bind(workspace)
          .all<Omit<Device, "tokenHash">>()
      ).results,
    create: async (id: string, name: string, hash: string) => {
      await db
        .prepare(
          "INSERT INTO devices(workspace_id,id,name,token_hash) VALUES(?,?,?,?)",
        )
        .bind(workspace, id, name, hash)
        .run();
    },
    revoke: async (id: string) => {
      await db
        .prepare(
          "UPDATE devices SET revoked_at=coalesce(revoked_at,?) WHERE workspace_id=? AND id=?",
        )
        .bind(Date.now(), workspace, id)
        .run();
    },
  };
}
