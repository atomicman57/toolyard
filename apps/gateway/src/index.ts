import { maintainRegistry, type RegistryBindings } from "./registry";

export type { GatewayBindings, GatewayDependencies } from "./app";
export { createGateway, hashApiKey } from "./app";
export { RegistryCoordinator } from "./registry";

/** Refuses every request until the gateway is composed with OAuth (#3), approvals
 * (#4) and a verified egress adapter (#20). Never imports test doubles.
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
