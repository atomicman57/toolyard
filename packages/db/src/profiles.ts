import type { D1Database } from "@cloudflare/workers-types";
/** Per-workspace admin quotas. Membership size is enforced here as well as at the
 * HTTP boundary, so no caller can exceed it.
 */
export const LIMITS = {
  agents: 1000,
  /** Undecided approvals. Agents choose operation IDs, so these bound the queue. */
  pendingApprovalsPerAgent: 16,
  pendingApprovalsPerWorkspace: 256,
  /** Calls running at once on one server. No agent may hold more than half. */
  callsPerServer: 8,
  callsPerServerPerAgent: 4,
  profiles: 64,
  membershipsPerAgent: 64,
  rules: 256,
} as const;
/** A membership list that is malformed or names a profile outside the workspace:
 * the caller's fault. Storage failures surface as other errors.
 */
export class InvalidMembershipError extends Error {
  constructor() {
    super("invalid_membership");
    this.name = "InvalidMembershipError";
  }
}
export interface StoredRule {
  readonly id: string;
  readonly profileId: string;
  readonly serverGlob: string;
  readonly toolGlob: string;
  readonly effect: "allow" | "deny" | "approve";
  readonly priority: number;
}
/** Snapshot order handed to policy: higher priority first; at equal priority the
 * more restrictive effect first (deny, then approve, then allow), so a first-match
 * evaluator resolves ties toward denial. Profile and rule IDs only make the order
 * total.
 */
const ruleOrder = (table = "") =>
  `${table}priority DESC, CASE ${table}effect WHEN 'deny' THEN 0 WHEN 'approve' THEN 1 ELSE 2 END, ${table}profile_id, ${table}id`;
/** Private implementation: only the issued-scope repository factory exposes it. */
export function profileRepositories(db: D1Database, workspace: string) {
  const statement = (sql: string, ...values: (string | number)[]) =>
    db.prepare(sql).bind(...values);
  return {
    async ruleCount(): Promise<number> {
      return (
        (
          await statement(
            "SELECT count(*) AS count FROM profile_rules WHERE workspace_id=?",
            workspace,
          ).first<{ count: number }>()
        )?.count ?? 0
      );
    },
    async list(): Promise<Array<{ id: string; name: string }>> {
      return (
        await statement(
          "SELECT id,name FROM profiles WHERE workspace_id=? ORDER BY name,id",
          workspace,
        ).all<{ id: string; name: string }>()
      ).results;
    },
    async exists(id: string): Promise<boolean> {
      return !!(await statement(
        "SELECT 1 AS found FROM profiles WHERE workspace_id=? AND id=?",
        workspace,
        id,
      ).first());
    },
    async named(name: string): Promise<boolean> {
      return !!(await statement(
        "SELECT 1 AS found FROM profiles WHERE workspace_id=? AND name=?",
        workspace,
        name,
      ).first());
    },
    async count(): Promise<number> {
      return (
        (
          await statement(
            "SELECT count(*) AS count FROM profiles WHERE workspace_id=?",
            workspace,
          ).first<{ count: number }>()
        )?.count ?? 0
      );
    },
    async create(id: string, name: string): Promise<void> {
      await statement(
        "INSERT INTO profiles (workspace_id,id,name) VALUES (?,?,?)",
        workspace,
        id,
        name,
      ).run();
    },
    async remove(id: string): Promise<boolean> {
      return (
        (
          await statement(
            "DELETE FROM profiles WHERE workspace_id=? AND id=?",
            workspace,
            id,
          ).run()
        ).meta.changes === 1
      );
    },
    async rules(profileId: string): Promise<StoredRule[]> {
      return (
        await statement(
          `SELECT id,profile_id AS profileId,server_glob AS serverGlob,tool_glob AS toolGlob,effect,priority FROM profile_rules WHERE workspace_id=? AND profile_id=? ORDER BY ${ruleOrder()}`,
          workspace,
          profileId,
        ).all<StoredRule>()
      ).results;
    },
    async addRule(rule: StoredRule): Promise<void> {
      await statement(
        "INSERT INTO profile_rules (workspace_id,profile_id,id,server_glob,tool_glob,effect,priority) VALUES (?,?,?,?,?,?,?)",
        workspace,
        rule.profileId,
        rule.id,
        rule.serverGlob,
        rule.toolGlob,
        rule.effect,
        rule.priority,
      ).run();
    },
    async removeRule(profileId: string, id: string): Promise<boolean> {
      return (
        (
          await statement(
            "DELETE FROM profile_rules WHERE workspace_id=? AND profile_id=? AND id=?",
            workspace,
            profileId,
            id,
          ).run()
        ).meta.changes === 1
      );
    },
    async memberships(agentId: string): Promise<string[]> {
      return (
        await statement(
          "SELECT profile_id FROM agent_profiles WHERE workspace_id=? AND agent_id=? ORDER BY profile_id",
          workspace,
          agentId,
        ).all<{ profile_id: string }>()
      ).results.map((row) => row.profile_id);
    },
    async assign(agentId: string, ids: readonly string[]): Promise<boolean> {
      if (
        ids.length > LIMITS.membershipsPerAgent ||
        new Set(ids).size !== ids.length
      )
        throw new InvalidMembershipError();
      const agent = await statement(
        "SELECT id FROM agents WHERE workspace_id=? AND id=? AND revoked_at IS NULL",
        workspace,
        agentId,
      ).first();
      if (!agent) return false;
      const profiles = await statement(
        "SELECT id FROM profiles WHERE workspace_id=? AND id IN (SELECT value FROM json_each(?))",
        workspace,
        JSON.stringify(ids),
      ).all<{ id: string }>();
      if (profiles.results.length !== ids.length)
        throw new InvalidMembershipError();
      await db.batch([
        statement(
          "DELETE FROM agent_profiles WHERE workspace_id=? AND agent_id=?",
          workspace,
          agentId,
        ),
        ...ids.map((id) =>
          statement(
            "INSERT INTO agent_profiles (workspace_id,agent_id,profile_id) VALUES (?,?,?)",
            workspace,
            agentId,
            id,
          ),
        ),
      ]);
      return true;
    },
    async forAgent(agentId: string): Promise<StoredRule[]> {
      return (
        await statement(
          `SELECT r.id,r.profile_id AS profileId,r.server_glob AS serverGlob,r.tool_glob AS toolGlob,r.effect,r.priority
        FROM profile_rules r JOIN agent_profiles m ON r.workspace_id=m.workspace_id AND r.profile_id=m.profile_id
        JOIN agents a ON a.workspace_id=m.workspace_id AND a.id=m.agent_id
        WHERE r.workspace_id=? AND a.id=? AND a.revoked_at IS NULL ORDER BY ${ruleOrder("r.")}`,
          workspace,
          agentId,
        ).all<StoredRule>()
      ).results;
    },
  };
}
