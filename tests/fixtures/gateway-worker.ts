import type { DurableObjectId } from "@cloudflare/workers-types";
import { agentOAuth } from "../../apps/gateway/src/agent-oauth";
import {
  createGateway,
  type GatewayBindings,
} from "../../apps/gateway/src/app";
import production from "../../apps/gateway/src/index";
import { ownerCredential } from "../../apps/gateway/src/owner";
import { ownerPasskeys } from "../../apps/gateway/src/passkeys";
import { core } from "../../packages/core/src/index";
import { workspaceScope } from "../../packages/db/src/index";
import { syntheticEgress } from "./egress";
import { OWNER_TOKEN_HASH } from "./owner";

interface Bindings extends GatewayBindings {
  LIMITER_MODE?: string;
  AUDIT?: string;
  APPROVAL_HOLD_MS?: string;
  PUBLIC_ORIGIN?: string;
  DOWNSTREAM: { fetch: typeof fetch };
}
let application: ReturnType<typeof createGateway> | undefined;
export default {
  fetch(
    incoming: Request,
    env: Bindings,
    context: Parameters<ReturnType<typeof createGateway>["fetch"]>[2],
  ): Promise<Response> | Response {
    const origin = incoming.headers.get("x-test-origin");
    const request = origin === null ? incoming : new Request(incoming);
    if (origin !== null) request.headers.set("Origin", origin);
    if (new URL(request.url).pathname === "/__log-probe") {
      console.info("local-e2e-log-probe");
      return new Response(null, { status: 204 });
    }
    if (new URL(request.url).pathname.startsWith("/__production"))
      return production.fetch();
    if (!application)
      application = createGateway({
        scope: workspaceScope("workspace-a"),
        audit: env.AUDIT === "on",
        ownerRoutes: ownerPasskeys(
          env.PUBLIC_ORIGIN ?? "https://gateway.test",
          ownerCredential(OWNER_TOKEN_HASH),
          "workspace-a",
        ),
        toolLimits: true,
        ...(env.APPROVALS
          ? { approvals: { holdMs: Number(env.APPROVAL_HOLD_MS ?? 0) } }
          : {}),
        // Registry mode wherever the suite binds the coordinator.
        ...(env.REGISTRY ? { registry: { core } } : {}),
        ...(env.OAUTH_KV
          ? {
              oauth: agentOAuth({
                issuer: env.PUBLIC_ORIGIN ?? "https://gateway.test",
                workspaceId: "workspace-a",
                owner: ownerCredential(OWNER_TOKEN_HASH),
              }),
            }
          : {}),
        authenticateAdmin: async (request) =>
          request.headers.get("x-test-admin") === "approved" ||
          (await ownerCredential(OWNER_TOKEN_HASH).verify(
            /^Bearer (\S+)$/i.exec(
              request.headers.get("Authorization") ?? "",
            )?.[1],
          ))
            ? workspaceScope("workspace-a")
            : undefined,
        core,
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
      name:
        | "CLIENT_LIMITER"
        | "AUTH_LIMITER"
        | "AGENT_LIMITER"
        | "TOOL_LIMITER",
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
    // `x-test-lost-completion` drops a call's completion on both of its paths.
    const { EVENTS, REGISTRY } = env;
    const lost =
      request.headers.has("x-test-lost-completion") && EVENTS && REGISTRY
        ? {
            EVENTS: {
              send: async () => {
                throw new Error("synthetic queue failure");
              },
            } as unknown as typeof EVENTS,
            REGISTRY: {
              idFromName: (name: string) => REGISTRY.idFromName(name),
              get: (id: DurableObjectId) => ({
                fetch: async (url: string, init?: { body?: string }) =>
                  init?.body?.includes(":finished")
                    ? new Response(null, { status: 503 })
                    : REGISTRY.get(id).fetch(url, init as never),
              }),
            } as unknown as typeof REGISTRY,
          }
        : {};
    return application.fetch(
      request,
      {
        ...env,
        ...lost,
        CLIENT_LIMITER: limiter("CLIENT_LIMITER"),
        AUTH_LIMITER: limiter("AUTH_LIMITER"),
        AGENT_LIMITER: limiter("AGENT_LIMITER"),
        TOOL_LIMITER: limiter("TOOL_LIMITER"),
      },
      context,
    );
  },
};
