# Deployment configuration

Nothing in this repository provisions or deploys resources by running tests or
builds. `pnpm exec wrangler deploy --dry-run --config apps/gateway/wrangler.jsonc`
only bundles. Checked-in resource IDs are inert placeholders; replace them in a
private deployment config. The default entry responds 503 with no-store.

Before enabling a preview, the operator must create D1, an OAuth KV namespace,
`toolyard-events` and its DLQ, and apply all D1 migrations in order. Keep the
Durable Object migration tags intact. Configure REGISTRY, APPROVALS and all four
rate-limit bindings. Provision exactly one workspace through trusted database
administration, using a non-personal opaque ID. Set WORKSPACE_ID to that ID and
PUBLIC_ORIGIN to the canonical HTTPS origin (no trailing slash). Worker secrets:

- OWNER_TOKEN_SHA256: SHA-256 of a randomly generated `tyo_` plus 43-character
  base64url 256-bit owner token. Keep the token in a password manager. A password
  in that format is not a substitute for cryptographic randomness.
- VAULT_KEYS: JSON object of version strings to base64url 32-byte KEKs, for example
  the shape `{"1":"<generated base64url key>"}`. This is a secret, never a var in a
  checked-in config. VAULT_CURRENT_VERSION names the active version.
- Optional APPROVAL_WEBHOOK_SECRET, paired with APPROVAL_WEBHOOK_URL; optional
  OTLP_URL. Only trusted public HTTPS destinations are admitted. See
  [event guarantees](adr/0008-audit-events.md).

Generate secrets locally into permission-restricted files or the secret manager,
then use Wrangler's secret input; do not paste them into logs or PRs. Back up old
KEKs before rotation: new keys do not decrypt old envelopes. Retain old versions
until every envelope has been rewrapped and verified.

The `global_fetch_strictly_public` flag is mandatory for OAuth metadata documents.
Preserve `nodejs_als`. The Worker accepts only its configured public origin, and
Cloudflare must set CF-Connecting-IP. Do not put an untrusted forwarding proxy in
front of it. The admin API requires the owner bearer; browser cookies and agent
credentials cannot administer it. Keep the default workers.dev and preview URLs
disabled until a private preview route is deliberately configured.

After configuring bindings and secrets, run the [live-check runbook](live-checks.md)
against that preview. Record actual results and platform versions in ADR-0003.
Only after it passes set EGRESS_VERIFIED=true, and only when ready to accept traffic
set GATEWAY_ENABLED=true. Both must be exactly `true`. Missing required configuration
continues to fail closed. The TLS option risk and Cloudflare-fronted upstream
limitation in ADR-0003 are release blockers until explicitly verified/accepted.

Local tests set synthetic keys and in-process bindings. No fixture verifier,
synthetic DNS route or mock upstream is imported by the production entry.
