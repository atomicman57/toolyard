import type {
  DurableObjectNamespace,
  MessageBatch,
} from "@cloudflare/workers-types";
import { guardedFetch, type PinnedEgress } from "@toolyard/proxy";
import {
  type AuditEvent,
  eventPayload,
  otlp,
  type Span,
  validEvent,
} from "@toolyard/telemetry";
import { registryRequest } from "./registry";
export interface GatewayEvent {
  workspaceId: string;
  event: AuditEvent;
  spans?: Span[];
}
export interface EventBindings {
  REGISTRY: DurableObjectNamespace;
  OTLP_URL?: string;
  APPROVAL_WEBHOOK_URL?: string;
  APPROVAL_WEBHOOK_SECRET?: string;
}
export async function journalEvent(
  registry: DurableObjectNamespace,
  workspace: string,
  event: AuditEvent,
): Promise<void> {
  const response = await registryRequest(
    registry,
    workspace,
    "/events",
    "POST",
    eventPayload(event),
  );
  if (!response.ok) throw new Error("Audit unavailable");
}
/** The Standard Webhooks signature: HMAC-SHA256 of id.timestamp.payload, v1 base64.
 * The key is the secret's raw UTF-8 bytes. Standard Webhooks libraries expect a
 * base64 `whsec_` secret instead, so give them the base64 of this one.
 */
export async function webhookHeaders(
  secret: string,
  id: string,
  timestamp: number,
  payload: string,
) {
  // Standard Webhooks / HookRelay stores a base64 key with a whsec_ prefix.
  // Keep explicit raw UTF-8 support for existing local configurations.
  let bytes: Uint8Array<ArrayBuffer>;
  if (secret.startsWith("whsec_")) {
    const encoded = secret.slice(6);
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        encoded,
      ) ||
      !encoded
    )
      throw new Error("Invalid webhook signing key");
    bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  } else bytes = new TextEncoder().encode(secret);
  if (!bytes.length) throw new Error("Invalid webhook signing key");
  const key = await crypto.subtle.importKey(
    "raw",
    bytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${timestamp}.${payload}`),
    ),
  );
  return {
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${btoa(String.fromCharCode(...mac))}`,
    "Content-Type": "application/json",
  };
}
/** Idempotent journal first; optional exports are at-least-once using stable IDs.
 * Retry transient failures; no payload is logged. The queue's DLQ keeps failures
 * inspectable instead of silently losing them after its retry budget.
 */
export async function consumeEvents(
  batch: MessageBatch<GatewayEvent>,
  env: EventBindings,
  egress: PinnedEgress,
): Promise<void> {
  const send = guardedFetch(egress);
  for (const message of batch.messages) {
    try {
      const body = message.body;
      if (
        !body ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(body.workspaceId) ||
        !validEvent(body.event)
      )
        throw new Error("Invalid event");
      await journalEvent(env.REGISTRY, body.workspaceId, body.event);
      if (env.OTLP_URL && body.spans?.length) {
        // Spans are produced only by this Worker, and explicit projection in otlp
        // drops fields outside the privacy-safe model.
        const response = await send(env.OTLP_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(otlp(body.spans)),
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("Export failed");
      }
      if (
        body.event.kind === "approval" &&
        body.event.status === "pending" &&
        env.APPROVAL_WEBHOOK_URL
      ) {
        if (!env.APPROVAL_WEBHOOK_SECRET)
          throw new Error("Webhook signing unavailable");
        const payload = eventPayload(body.event);
        const headers = await webhookHeaders(
          env.APPROVAL_WEBHOOK_SECRET,
          body.event.id,
          Math.floor(Date.now() / 1000),
          payload,
        );
        const response = await send(env.APPROVAL_WEBHOOK_URL, {
          method: "POST",
          headers,
          body: payload,
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("Webhook failed");
      }
      message.ack();
    } catch {
      message.retry({ delaySeconds: 30 });
    }
  }
}
