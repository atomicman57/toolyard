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

Workspace names must contain non-whitespace text and be at most 128 characters.
HTTP URLs require HTTPS on port 443, no embedded credentials or fragment, and a
public host. Literal private, loopback, link-local and reserved addresses and
local hostnames are rejected. `validServerUrl` matches the proxy's `outboundUrl`
exactly (`tests/url-parity.test.ts`), so every stored URL is one the transport
will dial. This lexical check does not resolve DNS: the future outbound transport
must enforce resolved-address checks on every connection/redirect to prevent DNS
rebinding. The import guard cannot detect aliased/computed imports or raw D1 bindings.

Migration 0001 was generated with Drizzle, then its copy SELECT was corrected
to initialize the new `rotated_at` column as NULL (the old table has no such
column). Existing rows must satisfy the new envelope length constraints; invalid
rows fail migration rather than being silently discarded.

All create/update paths validate server URLs, including enabling an existing
row. D1 additionally requires HTTPS URLs and blob-typed envelope columns.
Rotation persistence rejects key-version downgrades before its compare-and-swap.
The root test compiler retains DOM because it follows imports into the shared
vault WebCrypto implementation (`CryptoKey` and `AesKeyAlgorithm`). Node globals
alone do not provide those full interfaces; Workers exports differ from the
standard WebCrypto types. Package builds already use the same DOM definitions.
Removing DOM was verified to fail root typechecking; no UI/browser dependency is
introduced by retaining these compile-time types.

`servers.update` writes only the supplied fields, as a compare-and-swap on the URL
it read. It validates the URL being written, and validates the stored URL only
when the update enables the server. `setEnabled(id, false)` never validates, so
unsafe legacy rows can always be disabled. Any URL change deletes the server's
catalog and health in the same batch; a change of origin also deletes its
secrets. `secrets.rewrap` accepts the same key version (re-wrapping under the same
KEK with a fresh IV) and rejects only downgrades.
