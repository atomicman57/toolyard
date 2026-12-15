import {
  InvalidMembershipError,
  LIMITS,
  type repositories,
} from "@toolyard/db";
import { hashApiKey } from "./keys";

export type ScopedRepositories = ReturnType<typeof repositories>;
const validName = (name: unknown): name is string =>
  typeof name === "string" && !!name.trim() && name.length <= 128;
/** `*` and `?` wildcards; a run of `*` is rejected because it means nothing more
 * than one `*` and invites engines that treat `**` as a path wildcard.
 */
const validGlob = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-zA-Z0-9_*?-]{1,128}$/.test(value) &&
  !value.includes("**");
class InvalidBody extends Error {}
async function body(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new InvalidBody();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new InvalidBody();
  return parsed as Record<string, unknown>;
}
/** 32 random bytes as `ty_live_` plus 43 base64url characters. */
function newKey(): string {
  return `ty_live_${btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")}`;
}
export interface AgentEvents {
  /** Invalidate every listener's catalog (debounced). */
  publish(): void;
  /** Close an agent's open change streams now. */
  disconnect(agentId: string): void;
}

/** Called only behind the registry coordinator's authenticated owner boundary. */
export async function manageAgents(
  request: Request,
  repo: ScopedRepositories,
  events: AgentEvents,
): Promise<Response | undefined> {
  const parts = new URL(request.url).pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  if (parts[0] !== "agents" && parts[0] !== "profiles") return undefined;
  const headers = { "Cache-Control": "no-store" };
  const json = (payload: object, status = 200) =>
    Response.json(payload, { status, headers });
  try {
    return await route();
  } catch (error) {
    if (error instanceof InvalidBody)
      return json({ error: "invalid_request" }, 400);
    throw error;
  }

  async function route(): Promise<Response> {
    const id = parts[1];
    if (parts[0] === "agents") {
      if (request.method === "GET" && !id)
        return json(await repo.agents.list());
      if (request.method === "POST" && !id) {
        const input = await body(request);
        if (!validName(input["name"]))
          return json({ error: "invalid_name" }, 400);
        if ((await repo.agents.countActive()) >= LIMITS.agents)
          return json({ error: "agent_limit" }, 409);
        const key = newKey();
        const agentId = crypto.randomUUID();
        await repo.agents.create({
          id: agentId,
          name: input["name"],
          keyHash: await hashApiKey(key),
          keyPrefix: key.slice(0, 12),
          createdAt: Date.now(),
        });
        // The full key appears only in this response. D1 stores the hash and prefix.
        return json({ id: agentId, key }, 201);
      }
      if (!id) return json({ error: "not_found" }, 404);
      // 404 for unknown agents, 409 for a revoked one: rotate and revoke apply
      // only to active keys, and a second revoke must not look like a first.
      const inactive = async () =>
        (await repo.agents.get(id))
          ? json({ error: "agent_revoked" }, 409)
          : json({ error: "not_found" }, 404);
      if (request.method === "POST" && parts[2] === "revoke") {
        if (!(await repo.agents.revoke(id, Date.now()))) return inactive();
        events.disconnect(id);
        events.publish();
        return json({ revoked: true });
      }
      if (request.method === "POST" && parts[2] === "rotate") {
        const key = newKey();
        const rotated = await repo.agents.rotate(
          id,
          { keyHash: await hashApiKey(key), keyPrefix: key.slice(0, 12) },
          Date.now(),
        );
        if (!rotated) return inactive();
        // Streams opened with the old key end; the new key reconnects.
        events.disconnect(id);
        return json({ id, key });
      }
      if (request.method === "GET" && parts[2] === "events") {
        if (!(await repo.agents.get(id)))
          return json({ error: "not_found" }, 404);
        return json(await repo.agents.events(id));
      }
      if (parts[2] === "profiles") {
        if (!(await repo.agents.get(id)))
          return json({ error: "not_found" }, 404);
        if (request.method === "GET")
          return json({ profileIds: await repo.profiles.memberships(id) });
        if (request.method === "PUT") {
          const { profileIds } = await body(request);
          if (
            !Array.isArray(profileIds) ||
            profileIds.length > LIMITS.membershipsPerAgent ||
            profileIds.some((value) => typeof value !== "string") ||
            new Set(profileIds).size !== profileIds.length
          )
            return json({ error: "invalid_membership" }, 400);
          let assigned: boolean;
          try {
            // Unknown or foreign profile IDs are rejected inside the batch read.
            assigned = await repo.profiles.assign(id, profileIds as string[]);
          } catch (error) {
            // D1 failures are not the caller's fault; they propagate as 503.
            if (error instanceof InvalidMembershipError)
              return json({ error: "invalid_membership" }, 400);
            throw error;
          }
          if (assigned) events.publish();
          return json({ assigned }, assigned ? 200 : 409);
        }
      }
    }
    if (parts[0] === "profiles") {
      if (request.method === "GET" && !id)
        return json(await repo.profiles.list());
      if (request.method === "POST" && !id) {
        const input = await body(request);
        if (!validName(input["name"]))
          return json({ error: "invalid_name" }, 400);
        if (await repo.profiles.named(input["name"]))
          return json({ error: "profile_exists" }, 409);
        if ((await repo.profiles.count()) >= LIMITS.profiles)
          return json({ error: "profile_limit" }, 409);
        const profileId = crypto.randomUUID();
        await repo.profiles.create(profileId, input["name"]);
        return json({ id: profileId }, 201);
      }
      if (id) {
        if (!(await repo.profiles.exists(id)))
          return json({ error: "not_found" }, 404);
        if (request.method === "DELETE" && parts.length === 2) {
          await repo.profiles.remove(id);
          events.publish();
          return new Response(null, { status: 204, headers });
        }
        if (parts[2] === "rules") {
          if (request.method === "GET")
            return json(await repo.profiles.rules(id));
          if (request.method === "POST") {
            const input = await body(request);
            const { serverGlob, toolGlob, effect, priority } = input;
            if (
              !validGlob(serverGlob) ||
              !validGlob(toolGlob) ||
              (effect !== "allow" &&
                effect !== "deny" &&
                effect !== "approve") ||
              typeof priority !== "number" ||
              !Number.isInteger(priority) ||
              priority < 0 ||
              priority > 1000
            )
              return json({ error: "invalid_rule" }, 400);
            if ((await repo.profiles.ruleCount()) >= LIMITS.rules)
              return json({ error: "rule_limit" }, 409);
            const ruleId = crypto.randomUUID();
            await repo.profiles.addRule({
              id: ruleId,
              profileId: id,
              serverGlob,
              toolGlob,
              effect,
              priority,
            });
            events.publish();
            return json({ id: ruleId }, 201);
          }
          if (parts[3] && request.method === "DELETE") {
            const removed = await repo.profiles.removeRule(id, parts[3]);
            if (removed) events.publish();
            return json({ removed }, removed ? 200 : 404);
          }
        }
      }
    }
    return json({ error: "not_found" }, 404);
  }
}
