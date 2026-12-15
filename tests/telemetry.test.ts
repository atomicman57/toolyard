import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { webhookHeaders } from "../apps/gateway/src/events";
import {
  auditHash,
  eventPayload,
  GENESIS,
  otlp,
  traceContext,
  validEvent,
  verifyAudit,
} from "../packages/telemetry/src/index";

const event = {
  id: "call:started",
  at: 1,
  kind: "call" as const,
  agentId: "agent",
  tool: "demo__echo",
  argsHash: "a".repeat(64),
  status: "started",
};
it("verifies the chain, detects edits, missing rows, reordering and workspace swaps", () => {
  const first = {
    sequence: 1,
    id: event.id,
    payload: eventPayload(event),
    previousHash: GENESIS,
    hash: "",
  };
  first.hash = auditHash("a", 1, first.payload, GENESIS);
  const second = {
    ...first,
    sequence: 2,
    id: "call:finished",
    previousHash: first.hash,
  };
  second.hash = auditHash("a", 2, second.payload, second.previousHash);
  expect(verifyAudit("a", [first, second])).toBe(true);
  expect(verifyAudit("a", [first, { ...second, payload: "tampered" }])).toBe(
    false,
  );
  expect(verifyAudit("a", [second])).toBe(false);
  expect(verifyAudit("a", [second, first])).toBe(false);
  expect(verifyAudit("b", [first, second])).toBe(false);
  expect(verifyAudit("a", [second], first.hash, 1)).toBe(true);
});
it("projects only safe event fields", () => {
  expect(
    eventPayload({
      ...event,
      ...{ args: { secret: "private" }, exception: "private" },
    }),
  ).not.toContain("private");
  expect(validEvent(event)).toBe(true);
});
it.each([
  null,
  {},
  { ...event, id: "x\ny" },
  { ...event, at: NaN },
  { ...event, argsHash: "x" },
  { ...event, status: "credential" },
  { ...event, durationMs: -1 },
  { ...event, approvalId: "x" },
])("refuses malformed journal events %j", (value) =>
  expect(validEvent(value)).toBe(false),
);
describe("trace context", () => {
  it("continues a valid W3C parent", () =>
    expect(traceContext(`00-${"a".repeat(32)}-${"b".repeat(16)}-01`)).toEqual({
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
    }));
  it.each([
    null,
    "bad",
    `00-${"0".repeat(32)}-${"b".repeat(16)}-01`,
    `00-${"a".repeat(32)}-${"0".repeat(16)}-01`,
    `ff-${"a".repeat(32)}-${"b".repeat(16)}-01`,
  ])("drops malformed parents %j", (value) =>
    expect(traceContext(value)).toBeUndefined(),
  );
});
it("exports OTLP JSON with hex IDs, integer enums and nanosecond strings", () => {
  const payload = otlp([
    {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "execute_tool demo__echo",
      kind: 2,
      startMs: 1,
      endMs: 2,
      tool: "demo__echo",
      error: false,
    },
  ]);
  const span = payload.resourceSpans[0]?.scopeSpans[0]?.spans[0];
  expect(span).toMatchObject({
    traceId: "a".repeat(32),
    kind: 2,
    startTimeUnixNano: "1000000",
    endTimeUnixNano: "2000000",
    status: { code: 1 },
  });
});
it("signs the exact webhook bytes with stable event ID and delivery time", async () => {
  const secret = "synthetic-webhook-signing-key";
  const payload = eventPayload(event);
  const headers = await webhookHeaders(secret, event.id, 123, payload);
  const expected = createHmac("sha256", secret)
    .update(`${event.id}.123.${payload}`)
    .digest("base64");
  expect(headers["webhook-signature"]).toBe(`v1,${expected}`);
  expect(headers["webhook-id"]).toBe(event.id);
});
