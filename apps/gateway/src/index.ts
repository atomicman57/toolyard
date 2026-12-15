export type { GatewayBindings, GatewayDependencies } from "./app";
export { createGateway, hashApiKey } from "./app";

/** TODO(#2): compose createGateway with the owner's core implementation.
 * Refuse requests until then. Test doubles are never imported by this entry.
 */
export default {
  fetch(): Response {
    return Response.json(
      { error: "core_contract_unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  },
};
