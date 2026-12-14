# ADR-0002: Cloudflare hosting, D1 repositories and envelope encryption

Status: accepted for the v0.1 implementation plan

## Context

Toolyard targets a single owner per deployment, with workspace IDs for isolation
and demo sandboxes. It needs SQL storage for configuration and audit records,
single-writer coordination for approvals and refresh, and asynchronous events.
No measured production throughput or cost claims are made here.

## Decision

Use a Cloudflare Worker gateway, D1 (SQLite) through Drizzle, Durable Objects for
coordination, and Queues for events. The planned Next.js dashboard runs through
OpenNext and calls the gateway through a service binding rather than opening a
second database authorization boundary. Those runtimes are selected here; this
PR implements only local D1 storage and the vault, with no cloud provisioning.

Every request obtains a `WorkspaceScope` from verified authentication, never a
body/query parameter. Only `packages/db` owns SQL access. The package exports
scoped operations, not its schema or a query builder. A structural lint check
blocks direct SQL module and internal schema imports elsewhere. It does not track
aliases, computed imports, raw D1 bindings or query methods; review those separately. It is a development guard;
repository predicates and composite database constraints enforce ownership.
The workspace root uses its primary key as the scope. Child tables carry
`workspace_id`, including join tables added in later migrations.

Initial tables are workspaces, servers and secrets. IDs are composite with their
workspace, and vault rows reference `(workspace_id, server_id)`. This permits
identical IDs in different workspaces without linking their data. Subsequent
features add their tables and repositories together; unused OAuth, approval and
audit tables are deliberately deferred to their owning PRs. A trusted provisioning
function creates workspace roots; request handlers must never expose it.

Encrypt each secret with a random 256-bit DEK using AES-256-GCM. Wrap each DEK
using AES-256-GCM under a versioned 256-bit KEK supplied as a non-extractable
WebCrypto key from a Worker secret. Value and wrapping operations have independent
96-bit random IVs. AAD uses a fixed-position, versioned tuple of workspace, server
and field with a distinct purpose label; wrapped DEKs additionally bind the KEK
version. The tuple is an internal encryption format, not core canonical JSON.
Stored envelopes contain only ciphertext, both IVs, wrapped DEK and key version.

Rotation unwraps and re-wraps only the DEK. Value ciphertext and its IV do not
change. Persist a rotated envelope through a compare-and-swap on the old wrapped
DEK and version; retry from a fresh read on conflict. Keep old KEKs available
until every referencing envelope is migrated and verified. Neither code nor this
ADR automates KEK provisioning, retirement, scheduled rotation or backups.
Mutable raw DEK buffers are cleared in `finally`; JavaScript cannot guarantee
zeroization of all internal crypto/GC copies. Plaintext is returned only to the
trusted caller for immediate credential injection; handlers must never return or
log it. Crypto/database errors expose stable codes, with no original cause.

## Consequences and alternatives

Local integration tests use real workerd D1 through Miniflare without credentials.
Vault tests use WebCrypto. Schema, SQL migration and Drizzle snapshot are committed;
`pnpm db:generate` generates the next migration. Migrations must be applied by a
trusted local/deployment process, never an agent request.

The current compiler remains TypeScript 7. The boundary checker uses the pinned
TypeScript 5.9 parser API because TypeScript 7's compiler package does not expose
that JavaScript API. It does not change application typechecking. Miniflare 5's
native configuration format is used rather than the retired v4 constructor.

Reconsider D1 for sustained heavy audit writes or multi-owner product requirements.
Postgres through Hyperdrive would require new adapters and migrations; the scoped
repository surface is intended to contain that change, not make it automatic.
KMS-backed KEKs and a Node/Docker runtime are later alternatives. Deployment
configuration must independently verify current platform limits and pricing.

## References

- [Drizzle D1 guide](https://orm.drizzle.team/docs/connect-cloudflare-d1)
- [D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)
- [Miniflare](https://developers.cloudflare.com/workers/testing/miniflare/)
- [WebCrypto AES-GCM](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/encrypt#aes-gcm)

Random 96-bit GCM wrapping IVs require a conservative ceiling of approximately
2^32 encryptions per KEK across all workspaces (including rewraps). Rotate well
before that ceiling and track usage in the future key management service; this
PR does not implement a usage counter. Rotation records `rotated_at` in Unix
milliseconds independently of credential `updated_at`. Downgrades are rejected.
