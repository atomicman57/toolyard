# Registry, pinning and change delivery

The gateway factory and `RegistryCoordinator` require trusted composition. The
production Worker and coordinator still fail closed until owner core issue #2
supplies naming, policy and canonical fingerprints, and the owner supplies a
verified address-pinning egress adapter, vault keyring and admin-session verifier.
No runtime implementation of core, OAuth or action approvals is included here.
Definition approval below is registry administration, not action approval (#4).

The injected admin verifier returns an issued workspace scope, never a workspace
from request data. MCP keys cannot authorize `/admin/*`; cross-origin mutations
are rejected and request bodies are capped. Current registry transports are
bearer HTTP only. Unsupported connector/OAuth registrations fail explicitly.

| Admin operation                                 | Route                                                        |
| ----------------------------------------------- | ------------------------------------------------------------ |
| List/create server                              | GET/POST `/admin/servers`                                    |
| Change display name, URL or enabled flag        | PATCH `/admin/servers/:id`                                   |
| Remove server                                   | DELETE `/admin/servers/:id`                                  |
| Discover and synchronize definitions            | POST `/admin/servers/:id/sync`                               |
| Review current definition and approved baseline | GET `/admin/tools`                                           |
| Approve exact observed version                  | POST `/admin/servers/:id/approve` with `name`, `fingerprint` |

New and changed tools are quarantined. An immutable `tool_versions` history and
current `tool_catalog` store the allow-listed definition and owner fingerprint.
The current row retains the last approved definition, so an admin can compare
both complete definitions without rendering untrusted description HTML. Approval
compares the current fingerprint and returns 409 for a stale review. Removed tools
lose approval, including on reappearance. Endpoint changes clear the old catalog.
A workspace is capped at 64 servers, 256 current tools and 1 MiB of definitions.
History retention is an owner deployment concern; no pruning policy is invented.

Only enabled servers' approved current versions enter agent catalogs, through
injected policy. Calls reread the live upstream definition without the v0 list
cache and compare its fingerprint before invoking it. Drift prevents the call and
requests a resync. This closes a stale synchronization window; it cannot make an
untrusted upstream execute the meaning stated in its description.

A named Durable Object per workspace serializes mutations and commits each
snapshot through a D1 batch. Every Worker isolate forwards to that same object.
After approval, removal, quarantine, endpoint change or health visibility change,
it emits **invalidation only**, never names/definitions, to connected agents.
Each agent refetches through current authentication and policy. Legacy clients
use authenticated GET SSE; modern clients use `subscriptions/listen` with
`notifications.toolsListChanged: true`. Modern frames carry subscription IDs.
The fan-out is deliberately not an isolate-local SDK notifier.

There are at most 128 streams per workspace, each lasting at most 60 seconds.
Slow consumers are closed rather than accumulating an unbounded backlog. A
revoked agent is checked before each notification. Connections are transient:
after an object restart or reconnect, clients must refetch the current catalog;
there is no durable notification replay guarantee. Zero-TTL list hints and
no-store headers prevent treating a disconnected stream as a durable cache.

The coordinator uses SDK modern subscriptions or legacy unsolicited notifications
to resync on upstream changes. Watches have a 55-second lease, renew via alarms,
and use bounded retry backoff on failure. Health cron is every five minutes;
`MAINTENANCE_WORKSPACES` is a trusted deployment list, not an agent parameter.
Three consecutive sync/probe failures mark a server down and open its circuit for
30 seconds; the next permitted successful probe resets it. Discovery and probes
have a five-second timeout. The coordinator is the sole registry writer: callers
must not bypass it with direct repository mutations.

`pnpm check` verifies two independent gateway Workers sharing a real Durable
Object and D1: quarantine, exact/stale approvals, approved baseline, cross-isolate
legacy/modern fan-out, both upstream notification protocols, workspace isolation,
and health/circuit recovery. All fixtures and fingerprint doubles are synthetic;
they neither implement nor certify owner core algorithms.
