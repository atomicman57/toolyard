import type { MessageBatch } from "@cloudflare/workers-types";
import { core } from "@toolyard/core";
import {
  type ApprovalRuntime,
  ApprovalDO as BaseApprovalDO,
} from "./approvals";
import { consumeEvents, type GatewayEvent } from "./events";
import {
  type ProductionBindings,
  productionConfiguration,
  productionEgress,
  productionGateway,
} from "./production";
import {
  RegistryCoordinator as BaseRegistryCoordinator,
  maintainRegistry,
  type RegistryRuntime,
} from "./registry";

export type { GatewayBindings, GatewayDependencies } from "./app";
export { createGateway, hashApiKey } from "./app";
export class RegistryCoordinator extends BaseRegistryCoordinator {
  protected override runtime(): RegistryRuntime {
    const { keyring, publicOrigin } = productionConfiguration(
      this.env as ProductionBindings,
    );
    return { core, keyring, egress: productionEgress, publicOrigin };
  }
}
export class ApprovalDO extends BaseApprovalDO {
  protected override runtime(): ApprovalRuntime {
    const env = this.env as ProductionBindings;
    return {
      keyring: productionConfiguration(env).keyring,
      events: env.EVENTS!,
    };
  }
}
const applications = new WeakMap<
  object,
  ReturnType<typeof productionGateway>
>();
export default {
  async scheduled(_event: unknown, env: ProductionBindings): Promise<void> {
    if (env.GATEWAY_ENABLED !== "true") return;
    productionConfiguration(env);
    await maintainRegistry({
      ...env,
      MAINTENANCE_WORKSPACES: env.WORKSPACE_ID!,
    });
  },
  async queue(
    batch: MessageBatch<GatewayEvent>,
    env: ProductionBindings,
  ): Promise<void> {
    productionConfiguration(env);
    await consumeEvents(batch, env, productionEgress);
  },
  async fetch(
    request?: Request,
    env?: ProductionBindings,
    context?: Parameters<ReturnType<typeof productionGateway>["fetch"]>[2],
  ): Promise<Response> {
    try {
      if (!request || !env || !context) throw new Error("Missing runtime");
      let app = applications.get(env);
      if (!app) {
        app = productionGateway(env);
        applications.set(env, app);
      }
      const url = new URL(request.url);
      if (url.origin !== env.PUBLIC_ORIGIN)
        return Response.json(
          { error: "misdirected_request" },
          { status: 421, headers: { "Cache-Control": "no-store" } },
        );
      return await app.fetch(request, env, context);
    } catch {
      return Response.json(
        { error: "gateway_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  },
};

export { ConnectorHub } from "./connectors";
