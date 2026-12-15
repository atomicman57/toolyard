# ADR-0007: Argument-bound single-use approval

Status: accepted; verified locally through the official MCP SDK.

ApprovalDO is one single writer per workspace. It holds encrypted arguments and
atomic pending → approved/denied/expired → consumed transitions. Each approval ID
hashes agent, server, tool, pinned fingerprint, canonical arguments hash and an
optional `toolyard/operationId` MCP metadata value. The agent never supplies an
approval ID to authorize execution. Changed arguments, agent or fingerprint mean
a different approval. A new operation ID expresses fresh intent to repeat a
legitimate identical action; the default empty ID makes ordinary retries safe.

Pending calls hold for at most 25 seconds, then return an MCP tool error with
`structuredContent.approval` containing ID, state and expiry. An identical retry
continues the same operation. Denial, expiry and consumption are final. Approval
expires ten minutes after creation, including time already spent approved. The
owner lists approvals (decrypted full arguments) and decides through the admin API.
Same decisions are idempotent; conflicting decisions return 409. Agent credentials
cannot list or decide. Production calls use bearer owner authentication, never an
agent token or a cookie. Browser UI must use its authenticated server-side boundary.

Before a call is dispatched the durable transaction claims it by recording consumed.
Only the caller which changed approved to consumed may execute. A lost response or
a crash cannot replay a side effect. This is at-most-once dispatch, not exactly-once
remote effects: failure after claim requires new owner-reviewed intent, and Toolyard
never silently retries a dispatched consequential operation. The live tool fingerprint
and current policy/agent are checked before dispatch, including after a hold.

Arguments are envelope encrypted with workspace/server/approval AAD, are returned
only to the authenticated owner, and are erased on terminal transitions. Tombstones
remain to reject replay. Timestamp-indexed alarms expire pending records in bounded
batches; reads and decisions also enforce expiry. The durable transition event trail
contains IDs and argument hashes, never argument values. List and event APIs page
at 100 records. Retention of tombstones is deliberately conservative; an operator
must not erase these while old clients can retry operations.

The object has no public route. Only the composed gateway can address its binding.
Local fixtures shorten expiry and disable the hold; those overrides are absent from
production. Queue webhook delivery is composed with the events pipeline separately.
