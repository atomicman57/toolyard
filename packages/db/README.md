# @toolyard/db

D1/Drizzle schema, committed SQL migrations, and workspace-scoped repositories.
Construct scopes from verified authentication only. Callers receive operations,
never a raw database handle; cross-workspace reads behave like missing records.
The provisioning function is trusted bootstrap code, not an admin route.

`pnpm test` runs the committed migration against ephemeral local D1 via Miniflare,
including cross-workspace read/write/delete/rotation and foreign-key regressions.
`pnpm db:generate` generates migrations after schema changes; review SQL and snapshot
together. No command here connects to a remote database.

Secrets use WebCrypto-compatible byte arrays. After `vault.rewrap`, persist only
the wrapping fields with `secrets.rewrap`; a false result means a concurrent update
won and the caller must reread before retrying. This prevents rotation overwriting
a refreshed credential. Retain old KEKs until migration and verification complete.

See [ADR-0002](../../docs/adr/0002-cloudflare-hosting-and-d1.md). Future features add
their own tables and scoped operations in incremental migrations.
