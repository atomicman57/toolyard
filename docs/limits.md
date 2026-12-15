# Call limits

The production composition requires separate client, failed-authentication, agent
and agent/tool rate-limit bindings. Missing or throwing budgets fail closed.
The agent/tool key includes the authenticated workspace and agent plus the bounded
exposed tool name. Unknown names still spend that budget. Retry-After is 60 seconds.

These budgets use Cloudflare's rate limiting binding, which is approximate. Each
Cloudflare location counts separately and updates its counters asynchronously, so a
client spread over several locations can spend the budget in each, and a burst can
slightly exceed it. Treat them as abuse control, not as exact quotas. The call slots
and the pending approval caps below are exact: one Durable Object counts them.

RegistryCoordinator issues at most eight concurrent call leases per server across
all gateway isolates, and at most four of those to one agent, so a busy agent leaves
room for the others. Requests wait up to two seconds for a slot, then fail. The
lease is released in finally and expires after 35 seconds if an isolate dies. This
exceeds the proxy's 30-second combined deadline, so an expired lease cannot overlap
an indefinitely running gateway call. A remote server may of course continue work
after cancellation; this limit is not a remote execution transaction.

Leases don't wait in the registry's serialized write queue, where a sync can be held
up by a slow server; a storage transaction keeps the count exact. They still share the
workspace's one object: each call costs it two lease requests, plus one for each
100 ms spent waiting for a slot. The audit journal does use the queue, so a slow sync
can delay the start of an audited call. If that becomes the bottleneck, give each
server its own lease object.

Undecided approvals are capped at 16 per agent and 256 per workspace.

Approval waits do not occupy call slots. Fingerprints, policy and revocation are
checked before dispatch. The official downstream SDK validates structured results
against discovered outputSchema. The proxy caps arguments at 64 KiB, tools at 256
and responses at 1 MiB while streaming; it does not buffer an unbounded response.
