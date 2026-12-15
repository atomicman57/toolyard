# ADR-0008: Immutable audit events and optional exports

Status: accepted; local Queue and SDK coverage.

Every composed production tools/call writes a synchronous `started` journal event
before dispatch, including reads. This is stricter than the blueprint's queued
read audit and trades latency for a simpler failure boundary. Completion and spans
go through Queues; a failed enqueue falls back to synchronous journal persistence.
No audit availability means no consequential dispatch. Errors, pending decisions
and denials are recorded. Arguments are represented only by a canonical hash; no
argument preview, result, token, URL or exception text is exported.

RegistryCoordinator serializes append-only D1 journal writes per workspace. Each
row hashes workspace, monotonic sequence, canonical projected event and predecessor
hash. Stable event IDs make redelivery idempotent. The same ID with different bytes
is a conflict. SQL also guards the expected predecessor sequence. Statements remain
well below D1's bound-parameter limit. The verifier detects edits, interior deletion,
reordering and workspace swaps. A hash chain alone cannot detect tail truncation:
operators must retain an external head checkpoint for that threat.

Approval transitions have a durable outbox in ApprovalDO, written atomically with
the state and transition trail. Alarms retry delivery. Only hashes and IDs leave
the object. Queue delivery is at least once; the journal is idempotent. Optional
webhooks and OTLP may duplicate after an ambiguous network failure and receivers
must deduplicate stable IDs. Failed exports retry and eventually land in a DLQ.
Never configure an exporter or webhook endpoint that cannot be trusted with tool
names and IDs. A DLQ must be monitored and drained by the operator.

OTLP/HTTP JSON uses hex trace/span IDs, nanosecond decimal strings and integer
protobuf enums. Request and downstream spans use `execute_tool` and a safe tool
name. Only validated W3C traceparent continues; baggage, tracestate and arbitrary
agent metadata are dropped. The gateway makes a child traceparent in downstream
`_meta`, following [SEP-414](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/414-request-meta.md).

Pending approval notifications use Standard Webhooks HMAC-SHA256 over
`webhook-id.webhook-timestamp.payload`, with `webhook-signature: v1,<base64>`.
Use the same `whsec_<base64>` secret as HookRelay; Toolyard decodes the key bytes
before signing. A shared public Standard Webhooks vector, also tested in HookRelay,
checks byte-for-byte compatibility. Explicit raw UTF-8 secrets remain supported for
local configurations; do not treat an encoded secret as raw text. Receivers must
validate timestamp freshness and event IDs. Notifications contain no arguments; owners read the inbox
through the authenticated admin API. Optional delivery never authorizes a call.
