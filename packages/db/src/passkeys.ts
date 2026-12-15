import type { D1Database } from "@cloudflare/workers-types";
export interface Passkey {
  id: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string;
}
/** Open sign-in challenges. Anyone may ask for one, so the table is bounded. */
export const MAX_CHALLENGES = 128;
export function passkeyRepositories(db: D1Database, workspace: string) {
  return {
    list: async (credential: string) =>
      (
        await db
          .prepare(
            "SELECT id,counter,transports FROM owner_passkeys WHERE workspace_id=? AND credential_id=? ORDER BY id LIMIT 64",
          )
          .bind(workspace, credential)
          .all<{ id: string; counter: number; transports: string }>()
      ).results,
    get: async (id: string, credential: string) => {
      const row = await db
        .prepare(
          "SELECT id,public_key AS publicKey,counter,transports FROM owner_passkeys WHERE workspace_id=? AND id=? AND credential_id=?",
        )
        .bind(workspace, id, credential)
        .first<{
          id: string;
          publicKey: number[] | ArrayBuffer;
          counter: number;
          transports: string;
        }>();
      return row
        ? { ...row, publicKey: new Uint8Array(row.publicKey) }
        : undefined;
    },
    add: async (value: Passkey, credential: string) => {
      await db
        .prepare(
          "INSERT INTO owner_passkeys(workspace_id,id,credential_id,public_key,counter,transports) VALUES(?,?,?,?,?,?)",
        )
        .bind(
          workspace,
          value.id,
          credential,
          // A copy: the array may be a view into a larger buffer.
          value.publicKey.slice().buffer,
          value.counter,
          value.transports,
        )
        .run();
    },
    advance: async (
      id: string,
      credential: string,
      previous: number,
      next: number,
    ) =>
      (
        await db
          .prepare(
            "UPDATE owner_passkeys SET counter=? WHERE workspace_id=? AND id=? AND credential_id=? AND counter=?",
          )
          .bind(next, workspace, id, credential, previous)
          .run()
      ).meta.changes === 1,
    /** False when the table is full: nothing was stored, so nothing can verify. */
    challenge: async (
      idHash: string,
      credential: string,
      challenge: string,
      purpose: string,
      expiresAt: number,
    ): Promise<boolean> => {
      const results = await db.batch([
        db
          .prepare(
            "DELETE FROM owner_challenges WHERE workspace_id=? AND expires_at<=?",
          )
          .bind(workspace, Date.now()),
        db
          .prepare(
            "INSERT INTO owner_challenges(workspace_id,id_hash,credential_id,challenge,purpose,expires_at) SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM owner_challenges WHERE workspace_id=?)<?",
          )
          .bind(
            workspace,
            idHash,
            credential,
            challenge,
            purpose,
            expiresAt,
            workspace,
            MAX_CHALLENGES,
          ),
      ]);
      return results[1]?.meta.changes === 1;
    },
    consume: async (idHash: string, credential: string, purpose: string) =>
      await db
        .prepare(
          "DELETE FROM owner_challenges WHERE workspace_id=? AND id_hash=? AND credential_id=? AND purpose=? AND expires_at>? RETURNING challenge",
        )
        .bind(workspace, idHash, credential, purpose, Date.now())
        .first<{ challenge: string }>(),
  };
}
