# Registry, pinning and change delivery

The gateway factory and `RegistryCoordinator` require trusted composition. The
production Worker and coordinator still fail closed until the owner supplies a
verified address-pinning egress adapter, vault keyring and admin-session verifier.
Canonical fingerprints, names, risk and policy come from `@toolyard/core`
([ADR-0004](adr/0004-core-semantics.md)).
Definition approval below is registry administration, not action approval (#4).

Registry mode is chosen at composition (`createGateway({ registry: { core } })`),
never inferred from bindings. Only registry mode advertises
`tools.listChanged`. If it is configured without a `REGISTRY` binding, requests
fail with 503. Without registry mode the gateway proxies one enabled server live,
and `/admin/*` answers 503.

The injected admin verifier returns an issued workspace scope, never a workspace
from request data. MCP keys cannot authorize `/admin/*`; cross-origin mutations
are rejected and request bodies are capped. Admin routes share the per-client
`CLIENT_LIMITER`, and failed admin authentication spends the strict
`AUTH_LIMITER` budget, like `/mcp`. Malformed JSON, %-encoding or fields return
400 `invalid_request`. An approval body needs a string `name` and a 64-hex
`fingerprint`. Servers are registered over HTTP with `authKind` `none`, `bearer`
or `header`. Connector and OAuth registrations fail explicitly.

| Admin operation                                 | Route                                                        |
| ----------------------------------------------- | ------------------------------------------------------------ |
| List/create server                              | GET/POST `/admin/servers`                                    |
| Change display name, URL or enabled flag        | PATCH `/admin/servers/:id`                                   |
| Remove server                                   | DELETE `/admin/servers/:id`                                  |
| Store or replace the server's credential        | PUT `/admin/servers/:id/credential`                          |
| Remove the server's credential                  | DELETE `/admin/servers/:id/credential`                       |
| Discover and synchronize definitions            | POST `/admin/servers/:id/sync`                               |
| Review current definition and approved baseline | GET `/admin/tools`                                           |
| Approve exact observed version                  | POST `/admin/servers/:id/approve` with `name`, `fingerprint` |
| Set a tool's risk, or clear it with null        | POST `/admin/servers/:id/risk` with `name`, `risk`           |

A `bearer` server takes `{"value": "..."}`; a `header` server takes
`{"header": "X-Api-Key", "value": "..."}`. Names that frame the request or belong
to a proxy or the MCP transport (`Host`, `Content-*`, `Mcp-*`, `X-Forwarded-*` and
similar) are refused, as are control characters. The value is sealed by the vault
for that workspace, server and field, and no route returns it: `GET
/admin/servers` reports only `missing`, `expired`, `set` or `not_required`. Storing
a credential replaces whatever the server had, in one batch. Calls read the
endpoint and its credential together, so a credential is never paired with an
endpoint it wasn't stored for.

New and changed tools are quarantined. An immutable `tool_versions` history and
current `tool_catalog` store the allow-listed definition and owner fingerprint.
The current row retains the last approved definition, so an admin can compare
both complete definitions without rendering untrusted description HTML. Approval
compares the current fingerprint and returns 409 for a stale review. Removed tools
lose approval, including on reappearance. Agents are served the approved
definition text, never the latest observation, and only while the approved
fingerprint still equals the current one.

A tool's `risk` is `read`, `write`, `destructive`, `money` or `message`. Until the
owner sets it, `GET /admin/tools` reports null and policy guesses from the
annotations. The setting survives the tool disappearing and coming back. Set it
while reviewing a definition: a wildcard allow covers only `read` tools.

Any URL change clears the server's catalog, risk settings and health in the same D1 batch as the
update. A change of origin (scheme, host or port), including a switch to a
connector, also deletes the server's stored secrets in that batch, so a credential
issued for one host can never be sent to another. The PATCH response reports
`credentialCleared: true`, and the credential must be stored again for the new
endpoint. Renaming or disabling never validates the stored URL, so a legacy
unsafe row can always be taken offline. Enabling, or writing a new URL, does.
The update is a compare-and-swap on the URL it read: if a concurrent write moved
the endpoint first, nothing is written and PATCH answers 409 `conflict`; re-read
and retry.

A workspace is capped at 64 servers, 256 current tools and 1 MiB of definitions.
`tool_versions` keeps the 16 most recently observed definitions per tool; seeing a
known definition again (for example after a revert) refreshes its `observed_at`,
so it is not pruned as the oldest. The approved
baseline lives on the catalog row, so pruning never loses it.

Only enabled servers' approved current versions enter agent catalogs, through
injected policy. Calls reread the live upstream definition without the v0 list
cache and compare its fingerprint before invoking it. Drift prevents the call and
requests a resync. This closes a stale synchronization window; it cannot make an
untrusted upstream execute the meaning stated in its description. The check
always lists the upstream afresh; the 5-second list cache never applies to it.

A named Durable Object per workspace serializes mutations and commits each
snapshot through a D1 batch. Every Worker isolate forwards to that same object.
After approval, removal, quarantine, endpoint change or health visibility change,
it emits **invalidation only**, never names/definitions, to connected agents.
Changes within 250 ms are coalesced into one notification per stream.
Each agent refetches through current authentication and policy. Legacy clients
use authenticated GET SSE; modern clients use `subscriptions/listen` with
`notifications.toolsListChanged: true`. Modern frames carry subscription IDs.
The fan-out is deliberately not an isolate-local SDK notifier.

There are at most 128 streams per workspace and 4 per agent, each lasting at most
60 seconds. A stream holds at most 16 undelivered frames; a consumer that falls
that far behind is closed rather than buffered. Revocation is checked for all
listening agents in a single read before each notification; the IDs travel as one
JSON parameter, so the check stays within D1's 100 bound-parameter limit at the
full 128 streams. If that read fails, the coordinator logs
`registry.fanout.revocation_check_failed` and still delivers: frames carry no tool
data and every refetch re-authenticates, so failing open here only delays closing
a revoked agent's stream to the next check. Connections are transient:
after an object restart or reconnect, clients must refetch the current catalog;
there is no durable notification replay guarantee. Zero-TTL list hints and
no-store headers prevent treating a disconnected stream as a durable cache.

The coordinator uses SDK modern subscriptions or legacy unsolicited notifications
to resync on upstream changes. Notices are coalesced per server: the first starts
a sync at once and any others within 2 seconds of it fold into one trailing sync,
so a noisy upstream cannot force a full resync per notice. Watches have a 55-second lease, renew via alarms,
and use bounded retry backoff on failure. Health cron is every five minutes;
`MAINTENANCE_WORKSPACES` is a trusted deployment list, not an agent parameter.
The cron probes every listed workspace, even when some fail, then reports all
the failures together.
Three consecutive upstream failures (transport or protocol errors from the
server) mark it down and open its circuit for 30 seconds. Local faults such as a
missing credential, vault, fingerprinting, quota or D1 errors fail the sync but
don't count against the server's health; the next permitted successful probe resets it. Discovery and probes
have a five-second timeout. The coordinator is the sole registry writer: callers
must not bypass it with direct repository mutations, and
`tests/registry-writer.test.ts` fails if runtime code outside the coordinator
calls a server, credential or catalog write.

`pnpm check` verifies two independent gateway Workers sharing a real Durable
Object and D1: quarantine, exact/stale approvals, approved baseline, cross-isolate
legacy/modern fan-out, both upstream notification protocols, workspace isolation,
and health/circuit recovery. All upstreams and credentials are synthetic.
