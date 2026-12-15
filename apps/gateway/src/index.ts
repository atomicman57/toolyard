import { maintainRegistry, type RegistryBindings } from "./registry";

export type { GatewayBindings, GatewayDependencies } from "./app";
export { createGateway, hashApiKey } from "./app";
export { RegistryCoordinator } from "./registry";

/** TODO(#2): compose createGateway with the owner's core implementation.
 * Refuse requests until then. Test doubles are never imported by this entry.
 */
export default {
  scheduled(_event: unknown, env: RegistryBindings): Promise<void> {
    return maintainRegistry(env);
  },
  fetch(): Response {
    return Response.json(
      { error: "core_contract_unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  },
};
