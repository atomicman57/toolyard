import {
  type RegistryBindings,
  RegistryCoordinator,
  type RegistryRuntime,
} from "../../apps/gateway/src/registry";
import { core } from "../../packages/core/src/index";
import { syntheticEgress } from "./egress";
export class TestRegistryCoordinator extends RegistryCoordinator {
  protected override runtime(): RegistryRuntime {
    const env = this.env as RegistryBindings & {
      DOWNSTREAM: { fetch: typeof fetch };
      PUBLIC_ORIGIN?: string;
    };
    return {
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
      egress: syntheticEgress(env.DOWNSTREAM),
      publicOrigin: env.PUBLIC_ORIGIN ?? "https://gateway.test",
    };
  }
}

import type { MessageBatch, Queue } from "@cloudflare/workers-types";
import {
  consumeEvents,
  type GatewayEvent,
} from "../../apps/gateway/src/events";
export default {
  fetch: () => new Response(null, { status: 404 }),
  queue: (
    batch: MessageBatch<GatewayEvent>,
    env: RegistryBindings & { DOWNSTREAM: { fetch: typeof fetch } },
  ) => consumeEvents(batch, env, syntheticEgress(env.DOWNSTREAM)),
};

import {
  ApprovalDO,
  type ApprovalRuntime,
} from "../../apps/gateway/src/approvals";
export class TestApprovalDO extends ApprovalDO {
  protected override runtime(): ApprovalRuntime {
    return {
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
      ttlMs: this.ctx.id.name?.startsWith("quota")
        ? 600_000
        : Number(
            (this.env as { APPROVAL_TTL_MS?: string }).APPROVAL_TTL_MS ?? 1500,
          ),
      ...(this.ctx.id.name === "retention" ? { retentionMs: 50 } : {}),
      ...((this.env as { EVENTS?: Queue<GatewayEvent> }).EVENTS
        ? { events: (this.env as { EVENTS: Queue<GatewayEvent> }).EVENTS }
        : {}),
    };
  }
}

export { ConnectorHub } from "../../apps/gateway/src/connectors";
