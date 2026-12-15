import {
  createGateway,
  type GatewayBindings,
} from "../../apps/gateway/src/app";
import production from "../../apps/gateway/src/index";
import { workspaceScope } from "../../packages/db/src/index";
import { syntheticEgress } from "./egress";
import { fingerprint } from "./registry-core";

interface Bindings extends GatewayBindings {
  PROFILES_MODE?: string;
  LIMITER_MODE?: string;
  DOWNSTREAM: { fetch: typeof fetch };
}
// Test doubles ONLY. These do not implement naming overflow, policy precedence or risk.
// TODO(#2): replace test composition with the owner's core when it exists.
let application: ReturnType<typeof createGateway> | undefined;
export default {
  fetch(
    request: Request,
    env: Bindings,
    context: Parameters<ReturnType<typeof createGateway>["fetch"]>[2],
  ): Promise<Response> | Response {
    if (new URL(request.url).pathname === "/__log-probe") {
      console.info("local-e2e-log-probe");
      return new Response(null, { status: 204 });
    }
    if (new URL(request.url).pathname.startsWith("/__production"))
      return production.fetch();
    if (!application)
      application = createGateway({
        scope: workspaceScope("workspace-a"),
        // Registry mode wherever the suite binds the coordinator.
        ...(env.REGISTRY ? { registry: { core: { fingerprint } } } : {}),
        authenticateAdmin: async (request) =>
          request.headers.get("x-test-admin") === "approved"
            ? workspaceScope("workspace-a")
            : undefined,
        core: {
          exposedName: (slug, name) => `${slug}__${name}`,
          decide: ({ toolName, agentId, serverSlug, rules }) => {
            if (env.PROFILES_MODE === "strict") {
              // Minimal exact-match fixture, not the owner's glob/precedence engine.
              const matching = rules.filter(
                (rule) =>
                  rule.serverGlob === serverSlug && rule.toolGlob === toolName,
              );
              return matching.some(
                (rule) => rule.effect === "deny" || rule.effect === "approve",
              )
                ? "deny"
                : matching.some((rule) => rule.effect === "allow")
                  ? "allow"
                  : "deny";
            }
            return toolName === "blocked" || agentId === "denied-agent"
              ? "deny"
              : "allow";
          },
        },
        keyring: {
          currentVersion: 1,
          get: () =>
            crypto.subtle.importKey(
              "raw",
              new Uint8Array(32).fill(7),
              "AES-GCM",
              false,
              ["encrypt", "decrypt"],
            ),
        },
        // Only the registry harness's upstream answers the fixture's DNS route.
        egress: env.REGISTRY
          ? syntheticEgress(env.DOWNSTREAM)
          : {
              resolve: async () => ["93.184.216.34"],
              fetch: (request) => env.DOWNSTREAM.fetch(request),
            },
      });
    // `x-test-limited: CLIENT_LIMITER,AUTH_LIMITER` exhausts the named budgets.
    const exhausted = new Set(
      (request.headers.get("x-test-limited") ?? "").split(","),
    );
    const limiter = (
      name: "CLIENT_LIMITER" | "AUTH_LIMITER" | "AGENT_LIMITER",
    ) => {
      if (env.LIMITER_MODE === "native") return env[name];
      if (request.headers.get("x-test-missing-limiter") === name)
        return undefined as unknown as GatewayBindings["CLIENT_LIMITER"];
      return {
        limit: async () => {
          if (request.headers.get("x-test-throwing-limiter") === name)
            throw new Error("synthetic limiter failure");
          return { success: !exhausted.has(name) };
        },
      };
    };
    return application.fetch(
      request,
      {
        ...env,
        CLIENT_LIMITER: limiter("CLIENT_LIMITER"),
        AUTH_LIMITER: limiter("AUTH_LIMITER"),
        AGENT_LIMITER: limiter("AGENT_LIMITER"),
      },
      context,
    );
  },
};
