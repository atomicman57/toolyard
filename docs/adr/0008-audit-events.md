# ADR-0008: Hash-chained audit events and optional exports

Status: accepted; local Queue and SDK coverage.

Every composed production tools/call writes a synchronous `started` journal event
before dispatch, including reads. This is stricter than the blueprint's queued
read audit and trades latency for a simpler failure boundary. Completion and spans
go through Queues; a failed enqueue falls back to synchronous journal persistence.
No audit availability means no consequential dispatch. If both the queue and the
journal fail **after** a call has run, the agent still gets the call's real result: an
error would invite a retry of a side effect. The completion goes to the Worker log as
`audit.completion_lost`, and the journal keeps a `started` row with no `finished` one.
Alert on both. Errors, pending decisions
and denials are recorded. Arguments are represented only by `argsHash`; no argument
preview, result, token, URL or exception text is exported.

`argsHash` is an HMAC under a key derived per workspace from the vault's current key,
not a plain hash: arguments are often guessable, and a plain hash would confirm a guess.
The approval ID is computed from it, so it is protected too. Equal arguments have equal
hashes only within a workspace and one KEK version. Rotating the KEK while an approval
is undecided makes the agent's retry a new request.

Call and approval events both name a tool as the agent sees it, such as `demo__echo`.
A call that asked for or spent an approval carries its `approvalId`. To follow one
action, match on `approvalId`, `tool` and `argsHash`.

RegistryCoordinator serializes append-only D1 journal writes per workspace. Each
row hashes workspace, monotonic sequence, canonical projected event and predecessor
hash. Stable event IDs make redelivery idempotent. The same ID with different bytes
is a conflict. The journal is append-only by convention and tamper-evident only against
an external checkpoint. It is not immutable: the chain is neither signed nor anchored
elsewhere, so whoever can write to D1 can rewrite all of it consistently. SQL also guards the expected predecessor sequence. Statements remain
well below D1's bound-parameter limit. The verifier detects edits, interior deletion,
reordering and workspace swaps by someone who doesn't recompute the chain. It can't
detect a full rewrite or tail truncation: keep the latest sequence and hash somewhere
this account can't write, and compare.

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

Pending approval notifications use the Standard Webhooks headers and HMAC-SHA256 over
`webhook-id.webhook-timestamp.payload`, with `webhook-signature: v1,<base64>`.
Use the same `whsec_<base64>` secret as HookRelay; Toolyard decodes the key bytes
before signing. A shared public Standard Webhooks vector, also tested in HookRelay,
checks byte-for-byte compatibility. Explicit raw UTF-8 secrets remain supported for
local configurations, but a secret that starts with `whsec_` is always decoded, never
used as raw text. With a webhook URL set, a missing or malformed secret stops the
gateway from starting. Receivers must
validate timestamp freshness and event IDs. Notifications contain no arguments; owners read the inbox
through the authenticated admin API. Optional delivery never authorizes a call.
