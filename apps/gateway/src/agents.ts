import type { repositories } from "@toolyard/db";
import { hashApiKey } from "./keys";
export type ScopedRepositories = ReturnType<typeof repositories>;
const validName = (name: unknown): name is string =>
  typeof name === "string" && !!name.trim() && name.length <= 128;
/** Called only behind the registry coordinator's authenticated owner boundary. */
export async function manageAgents(
  request: Request,
  repo: ScopedRepositories,
  publish: () => Promise<void>,
): Promise<Response | undefined> {
  const parts = new URL(request.url).pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  if (parts[0] !== "agents" && parts[0] !== "profiles") return undefined;
  const headers = { "Cache-Control": "no-store" };
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers });
  const id = parts[1];
  if (parts[0] === "agents") {
    if (request.method === "GET" && !id) return json(await repo.agents.list());
    if (request.method === "POST" && !id) {
      const input = (await request.json()) as { name?: unknown };
      if (!validName(input?.name)) return json({ error: "invalid_name" }, 400);
      if ((await repo.agents.list()).length >= 1000)
        return json({ error: "agent_limit" }, 409);
      const key = `ty_live_${btoa(
        String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
      )
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")}`;
      const agentId = crypto.randomUUID();
      await repo.agents.create({
        id: agentId,
        name: input.name,
        keyHash: await hashApiKey(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      });
      // The full key appears only in this response. D1 stores the hash and short prefix.
      return json({ id: agentId, key }, 201);
    }
    if (id && request.method === "POST" && parts[2] === "revoke") {
      const revoked = await repo.agents.revoke(id, Date.now());
      if (revoked) await publish();
      return json({ revoked }, revoked ? 200 : 404);
    }
    if (id && parts[2] === "profiles") {
      const agent = await repo.agents.get(id);
      if (!agent) return json({ error: "not_found" }, 404);
      if (request.method === "GET")
        return json({ profileIds: await repo.profiles.memberships(id) });
      if (request.method === "PUT") {
        const input = (await request.json()) as { profileIds?: unknown };
        if (
          !Array.isArray(input?.profileIds) ||
          input.profileIds.length > 64 ||
          input.profileIds.some((id) => typeof id !== "string") ||
          new Set(input.profileIds).size !== input.profileIds.length
        )
          return json({ error: "invalid_membership" }, 400);
        const known = new Set(
          (await repo.profiles.list()).map((profile) => profile.id),
        );
        if (input.profileIds.some((id) => !known.has(id)))
          return json({ error: "invalid_membership" }, 400);
        const assigned = await repo.profiles.assign(id, input.profileIds);
        if (assigned) await publish();
        return json({ assigned }, assigned ? 200 : 409);
      }
    }
  }
  if (parts[0] === "profiles") {
    if (request.method === "GET" && !id)
      return json(await repo.profiles.list());
    if (request.method === "POST" && !id) {
      const input = (await request.json()) as { name?: unknown };
      if (!validName(input?.name)) return json({ error: "invalid_name" }, 400);
      if ((await repo.profiles.list()).length >= 64)
        return json({ error: "profile_limit" }, 409);
      const profileId = crypto.randomUUID();
      await repo.profiles.create(profileId, input.name);
      return json({ id: profileId }, 201);
    }
    if (id) {
      if (!(await repo.profiles.list()).some((profile) => profile.id === id))
        return json({ error: "not_found" }, 404);
      if (request.method === "DELETE" && parts.length === 2) {
        await repo.profiles.remove(id);
        await publish();
        return new Response(null, { status: 204, headers });
      }
      if (parts[2] === "rules") {
        if (request.method === "GET")
          return json(await repo.profiles.rules(id));
        if (request.method === "POST") {
          const input = (await request.json()) as {
            serverGlob?: unknown;
            toolGlob?: unknown;
            effect?: unknown;
            priority?: unknown;
          };
          const glob = (value: unknown): value is string =>
            typeof value === "string" && /^[a-zA-Z0-9_*?-]{1,128}$/.test(value);
          if (
            !input ||
            !glob(input.serverGlob) ||
            !glob(input.toolGlob) ||
            (input.effect !== "allow" &&
              input.effect !== "deny" &&
              input.effect !== "approve") ||
            !Number.isInteger(input.priority) ||
            typeof input.priority !== "number" ||
            input.priority < 0 ||
            input.priority > 1000
          )
            return json({ error: "invalid_rule" }, 400);
          if ((await repo.profiles.ruleCount()) >= 256)
            return json({ error: "rule_limit" }, 409);
          const ruleId = crypto.randomUUID();
          await repo.profiles.addRule({
            id: ruleId,
            profileId: id,
            serverGlob: input.serverGlob,
            toolGlob: input.toolGlob,
            effect: input.effect,
            priority: input.priority,
          });
          await publish();
          return json({ id: ruleId }, 201);
        }
        if (parts[3] && request.method === "DELETE") {
          const removed = await repo.profiles.removeRule(id, parts[3]);
          if (removed) await publish();
          return json({ removed }, removed ? 200 : 404);
        }
      }
    }
  }
  return json({ error: "not_found" }, 404);
}
