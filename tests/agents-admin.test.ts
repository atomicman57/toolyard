import { describe, expect, it } from "vitest";
import {
  manageAgents,
  type ScopedRepositories,
} from "../apps/gateway/src/agents";
import { InvalidMembershipError } from "../packages/db/src/index";

/** Route-level error mapping, with a repository double that fails on demand. */
function assign(failure: Error) {
  const repo = {
    agents: { get: async () => ({ id: "agent" }) },
    profiles: {
      assign: async () => {
        throw failure;
      },
    },
  } as unknown as ScopedRepositories;
  return manageAgents(
    new Request("https://registry/agents/agent/profiles", {
      method: "PUT",
      body: JSON.stringify({ profileIds: ["unknown"] }),
    }),
    repo,
    { publish: () => {}, disconnect: () => {} },
  );
}

describe("membership assignment errors", () => {
  it("answers 400 for a membership the repository rejects as invalid", async () => {
    const response = await assign(new InvalidMembershipError());
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: "invalid_membership" });
  });
  it("lets storage failures propagate instead of blaming the caller", async () => {
    const outage = new Error("D1_ERROR: synthetic outage");
    await expect(assign(outage)).rejects.toBe(outage);
  });
});
