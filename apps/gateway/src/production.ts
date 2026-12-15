import { connect } from "cloudflare:sockets";
import { core } from "@toolyard/core";
import { workspaceScope } from "@toolyard/db";
import { createPinnedEgress } from "@toolyard/proxy";
import type { Keyring } from "@toolyard/vault";
import { agentOAuth } from "./agent-oauth";
import { createGateway, type GatewayBindings } from "./app";
import { type EventBindings, webhookKey } from "./events";
import { ownerCredential } from "./owner";
import { ownerPasskeys } from "./passkeys";
import type { RegistryBindings } from "./registry";
export interface ProductionBindings
  extends Omit<GatewayBindings, "REGISTRY">,
    RegistryBindings,
    EventBindings {
  GATEWAY_ENABLED?: string;
  EGRESS_VERIFIED?: string;
  PUBLIC_ORIGIN?: string;
  WORKSPACE_ID?: string;
  OWNER_TOKEN_SHA256?: string;
  /** JSON object: positive version strings -> base64url 256-bit KEKs. */
  VAULT_KEYS?: string;
  VAULT_CURRENT_VERSION?: string;
}
export const productionEgress = createPinnedEgress({ connect });
export function productionConfiguration(env: ProductionBindings) {
  if (env.GATEWAY_ENABLED !== "true" || env.EGRESS_VERIFIED !== "true")
    throw new Error("Gateway disabled");
  if (
    !env.DB ||
    !env.REGISTRY ||
    !env.APPROVALS ||
    !env.CONNECTORS ||
    !env.OAUTH_KV ||
    !env.EVENTS ||
    !env.CLIENT_LIMITER ||
    !env.AUTH_LIMITER ||
    !env.AGENT_LIMITER ||
    !env.TOOL_LIMITER
  )
    throw new Error("Required binding missing");
  // Without it, fetching a client's metadata document could reach private addresses.
  const runtime = globalThis as {
    Cloudflare?: { compatibilityFlags?: Record<string, boolean> };
  };
  if (
    runtime.Cloudflare?.compatibilityFlags?.["global_fetch_strictly_public"] !==
    true
  )
    throw new Error("Required compatibility flag missing");
  if (
    !env.PUBLIC_ORIGIN ||
    new URL(env.PUBLIC_ORIGIN).origin !== env.PUBLIC_ORIGIN ||
    !env.PUBLIC_ORIGIN.startsWith("https://")
  )
    throw new Error("Invalid public origin");
  if (
    !env.WORKSPACE_ID ||
    !env.OWNER_TOKEN_SHA256 ||
    !/^[a-f0-9]{64}$/.test(env.OWNER_TOKEN_SHA256)
  )
    throw new Error("Owner configuration missing");
  // Otherwise the first approval would find it, and its notification would be lost.
  if (env.APPROVAL_WEBHOOK_URL) webhookKey(env.APPROVAL_WEBHOOK_SECRET);
  const scope = workspaceScope(env.WORKSPACE_ID);
  const raw = JSON.parse(env.VAULT_KEYS ?? "null") as unknown;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 8
  )
    throw new Error("Invalid keyring");
  const keys = new Map<number, Promise<CryptoKey>>();
  for (const [version, value] of Object.entries(raw)) {
    if (
      !/^[1-9][0-9]{0,5}$/.test(version) ||
      typeof value !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(value)
    )
      throw new Error("Invalid keyring");
    const bytes = Uint8Array.from(
      atob(value.replaceAll("-", "+").replaceAll("_", "/") + "="),
      (c) => c.charCodeAt(0),
    );
    if (bytes.length !== 32) throw new Error("Invalid keyring");
    keys.set(
      Number(version),
      crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]),
    );
    bytes.fill(0);
  }
  const currentVersion = Number(env.VAULT_CURRENT_VERSION);
  if (!keys.has(currentVersion)) throw new Error("Current KEK missing");
  const keyring: Keyring = {
    currentVersion,
    get: async (version) => {
      const key = keys.get(version);
      if (!key) throw new Error("KEK unavailable");
      return key;
    },
  };
  const owner = ownerCredential(env.OWNER_TOKEN_SHA256);
  return { scope, keyring, owner, publicOrigin: env.PUBLIC_ORIGIN };
}
export function productionGateway(env: ProductionBindings) {
  const { scope, keyring, owner, publicOrigin } = productionConfiguration(env);
  return createGateway({
    scope,
    core,
    keyring,
    egress: productionEgress,
    registry: { core },
    approvals: {},
    ownerRoutes: ownerPasskeys(publicOrigin, owner, scope.workspaceId),
    audit: true,
    toolLimits: true,
    oauth: agentOAuth({
      issuer: publicOrigin,
      workspaceId: scope.workspaceId,
      owner,
    }),
    authenticateAdmin: async (request) =>
      (await owner.verify(
        /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1],
      ))
        ? scope
        : undefined,
  });
}
