import { canonicalJson, sha256Hex } from "@toolyard/core";

export interface AuditEvent {
  id: string;
  at: number;
  kind: "call" | "approval";
  agentId: string;
  tool: string;
  argsHash: string;
  status: string;
  approvalId?: string;
  durationMs?: number;
}
export interface AuditRow {
  sequence: number;
  id: string;
  payload: string;
  previousHash: string;
  hash: string;
}
export const GENESIS = "0".repeat(64);
export function auditHash(
  workspace: string,
  sequence: number,
  payload: string,
  previousHash: string,
): string {
  return sha256Hex(canonicalJson([workspace, sequence, payload, previousHash]));
}
export function verifyAudit(
  workspace: string,
  rows: readonly AuditRow[],
  previousHash = GENESIS,
  sequence = 0,
): boolean {
  for (const row of rows) {
    if (
      row.sequence !== sequence + 1 ||
      row.previousHash !== previousHash ||
      row.hash !==
        auditHash(workspace, row.sequence, row.payload, row.previousHash)
    )
      return false;
    sequence = row.sequence;
    previousHash = row.hash;
  }
  return true;
}
export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 2 | 3;
  startMs: number;
  endMs: number;
  tool: string;
  error: boolean;
}
export function traceContext(
  value: unknown,
): { traceId: string; parentSpanId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(?:00|01)$/.exec(value);
  const traceId = match?.[1];
  const parentSpanId = match?.[2];
  return traceId &&
    parentSpanId &&
    traceId !== "0".repeat(32) &&
    parentSpanId !== "0".repeat(16)
    ? { traceId, parentSpanId }
    : undefined;
}
/** OTLP/HTTP JSON: hexadecimal IDs, decimal nanosecond strings, integer enums.
 * No arguments, results, tokens, URLs or exception text enter a span.
 */
export function otlp(spans: readonly Span[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "toolyard-gateway" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "toolyard", version: "0.1.0" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: (
                BigInt(Math.trunc(span.startMs)) * 1_000_000n
              ).toString(),
              endTimeUnixNano: (
                BigInt(Math.trunc(span.endMs)) * 1_000_000n
              ).toString(),
              attributes: [
                {
                  key: "gen_ai.operation.name",
                  value: { stringValue: "execute_tool" },
                },
                { key: "gen_ai.tool.name", value: { stringValue: span.tool } },
              ],
              status: { code: span.error ? 2 : 1 },
            })),
          },
        ],
      },
    ],
  };
}
export function validEvent(value: unknown): value is AuditEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as AuditEvent;
  return (
    typeof event.id === "string" &&
    /^[a-zA-Z0-9_:-]{1,160}$/.test(event.id) &&
    Number.isSafeInteger(event.at) &&
    event.at > 0 &&
    ["call", "approval"].includes(event.kind) &&
    typeof event.agentId === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(event.agentId) &&
    typeof event.tool === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(event.tool) &&
    /^[a-f0-9]{64}$/.test(event.argsHash) &&
    [
      "started",
      "ok",
      "error",
      "pending",
      "approved",
      "denied",
      "expired",
      "consumed",
    ].includes(event.status) &&
    (event.durationMs === undefined ||
      (Number.isSafeInteger(event.durationMs) && event.durationMs >= 0)) &&
    (event.approvalId === undefined || /^[a-f0-9]{64}$/.test(event.approvalId))
  );
}
/** Explicit fields only: even a malformed queue message cannot smuggle arguments
 * or provider text into the permanent journal.
 */
export function eventPayload(event: AuditEvent): string {
  return canonicalJson({
    id: event.id,
    at: event.at,
    kind: event.kind,
    agentId: event.agentId,
    tool: event.tool,
    argsHash: event.argsHash,
    status: event.status,
    ...(event.approvalId ? { approvalId: event.approvalId } : {}),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
  });
}
