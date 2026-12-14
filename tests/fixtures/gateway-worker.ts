import {
  createGateway,
  type GatewayBindings,
} from "../../apps/gateway/src/app";
import { workspaceScope } from "../../packages/db/src/index";

interface Bindings extends GatewayBindings {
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
    if (!application)
      application = createGateway({
        scope: workspaceScope("workspace-a"),
        core: {
          exposedName: (slug, name) => `${slug}__${name}`,
          decide: ({ toolName, agentId }) =>
            toolName === "blocked" || agentId === "denied-agent"
              ? "deny"
              : "allow",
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
        downstreamFetch: async (input, init) =>
          env.DOWNSTREAM.fetch(new Request(input, init)),
      });
    return application.fetch(request, env, context);
  },
};
