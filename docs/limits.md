# Call limits

The production composition requires separate client, failed-authentication, agent
and agent/tool rate-limit bindings. Missing or throwing budgets fail closed.
The agent/tool key includes the authenticated workspace and agent plus the bounded
exposed tool name. Unknown names still spend that budget. Retry-After is 60 seconds.

RegistryCoordinator issues at most eight concurrent call leases per server across
all gateway isolates. Requests wait up to two seconds for a slot, then fail. The
lease is released in finally and expires after 35 seconds if an isolate dies. This
exceeds the proxy's 30-second combined deadline, so an expired lease cannot overlap
an indefinitely running gateway call. A remote server may of course continue work
after cancellation; this limit is not a remote execution transaction.

Approval waits do not occupy call slots. Fingerprints, policy and revocation are
checked before dispatch. The official downstream SDK validates structured results
against discovered outputSchema. The proxy caps arguments at 64 KiB, tools at 256
and responses at 1 MiB while streaming; it does not buffer an unbounded response.
