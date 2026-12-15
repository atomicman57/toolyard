# Security policy

Toolyard 0.1.0 is a self-hosted, single-owner gateway release candidate. Local tests
are evidence for specific controls, not an independent security audit or permission
to attach real services before the [release gates](docs/release-checklist.md) pass.
Security fixes will target the latest 0.1.x source; no response-time SLA is promised.

## Reporting

Use GitHub **Security → Report a vulnerability** privately when available. Do not
post credentials, personal data or exploit payloads in public issues. If private
reporting is unavailable, open a minimal request for a private channel without
sensitive details. Include the affected commit, a synthetic reproduction, trust
boundary and impact. Never send a live token or customer tool arguments.

## Deployment and credential boundaries

The public demo never holds a real credential. An owner's deployment must use a
separate private Cloudflare account/project that the demo pipeline cannot deploy
to. Fake tools have no outbound-network implementation; demo gateway transport is
an allowlisted service binding. Tests deny external network access.

Production is disabled unless both GATEWAY_ENABLED and EGRESS_VERIFIED are exactly true,
with every required binding, canonical origin, owner hash and keyring present. Do not
bypass [ADR-0003](docs/adr/0003-pinned-egress-adapter.md): pinning must be verified on
deployed Workers, including hostname verification and HTTP framing. The
Cloudflare-controlled TLS rollout gate and Cloudflare-IP restriction can make egress
unavailable. Failure must not enable unpinned fetch or weaken TLS. The adapter's 1 MiB
response cap covers the entire body, including long SSE streams; clients reconnect and
refetch when a stream ends.

Agent keys are random, hashed at rest and returned once. Revocation is checked on
each request; it does not cancel an already-running operation. Profiles deny by
default. Workspace identity comes from trusted composition/authentication, not
client input; composite foreign keys and repositories enforce ownership. The SQL
import check is a development guard, not a security sandbox.

Downstream credentials are AES-256-GCM envelope-encrypted with workspace/server/field
AAD, versioned KEKs and per-secret DEKs. They are decrypted in memory only and are
not passed to agents or logs. Parsed catalogs/results containing the literal
injected credential are rejected, including JSON-escaped forms. Encoded, fragmented
or transformed exfiltration cannot be detected generally: a malicious provider or
compromised owner/runtime remains outside that guarantee. Trust each server with
its own scoped credential and minimize provider permissions.

Agent OAuth uses MCP protected-resource and authorization-server metadata, PKCE
S256, explicit audience/resource binding, short-lived access tokens, rotated refresh
tokens and revocation. Revoking an agent is checked immediately in D1; individual
KV grant revocation may have the provider's documented cache delay (up to one
minute).

Refresh tokens expire seven days from consent, without sliding renewal. Reuse revokes
the grant: the gateway keeps a hash of every refresh token it issues, and one that it
issued but that no longer works ends the whole grant, access tokens included. The
previous token still works until its successor is first used, so a lost response isn't
a lockout. A thief who replays it in that window displaces the client's token, and the
client's next refresh then revokes both. Detection reads Workers KV, so a replay from
another location can go unseen for up to about a minute. If you suspect a leak, revoke
the agent: that takes effect on the next request.

Downstream OAuth uses a separate issuer-bound grant, sealed tokens and single-flight
refresh. No agent-token passthrough is supported. See [OAuth](docs/oauth.md).

Owner passkeys require the configured RP/origin and user verification, single-use
five-minute challenges and counter compare-and-swap. Bootstrap/recovery uses a
random owner bearer, with only its hash in the gateway. Keep it offline/in a secret
manager; possession can administer the gateway and enroll a passkey. Rotation
invalidates associated sessions/passkeys. Browser cookies cannot call `/admin` or
`/mcp`; the console checks the current session before its server-only service-binding
bearer is used. Next actions and owner forms enforce same-origin mutations. CSP,
React escaping and visible Unicode-control rendering constrain definition content.

## Approval and execution guarantees

Approvals bind workspace, agent, server, tool, pinned fingerprint, canonical argument
hash and optional operation ID. Arguments are encrypted while pending and erased on
terminal transitions. Decisions are idempotent; conflicting decisions fail. After a
hold, policy, revocation and the live definition are checked again before the approval
is spent, so a revoked agent or changed policy leaves it unspent. Claims are atomic and
single-use before dispatch. A crash or ambiguous downstream failure after a claim can
consume an approval without confirming a side effect: this is at-most-once dispatch, not
distributed exactly-once execution. Review downstream state before creating new intent
after an uncertain result. Identical consumed retries cannot spend the decision again.

Agents choose their own operation IDs, so undecided approvals are capped at 16 per agent
and 256 per workspace; past that the agent gets an error and nothing is stored. An
approval expires after ten minutes. Its record, events and any undelivered notification
are deleted seven days later, so export anything you need for longer. An identical call
after that starts a new request that needs a new decision. Owner responses that carry
decrypted arguments are always `Cache-Control: no-store`. Approval does not prove that
the provider behaves honestly.

## Audit, exports and operations

A synchronous started record precedes call execution; queue delivery completes records
and spans idempotently. Approval state events use a durable outbox. Audit payloads
contain IDs, safe tool names, status and argument hashes keyed per workspace, not raw
tool arguments/results or exception text. Hash chains detect edits only relative to a
trusted checkpoint: they do not prevent an administrator replacing/deleting an entire
chain. Keep independent checkpoints/backups. Full arguments appear only in the
authenticated pending approval inbox. CSV neutralizes formula prefixes; JSON preserves
chain verification bytes.

Optional OTLP/webhook exports disclose tool names and opaque IDs to their configured
receiver. They retry at least once and require receiver deduplication. HookRelay
notifications use Standard Webhooks headers with decoded `whsec_` keys. Monitor
and drain the DLQ; a notification never authorizes execution. Choose retention,
backups and storage budgets before real use. Production audit has no public delete
API; ephemeral demo cleanup is a separate trusted composition.

Local connectors can execute only operator-authored allowlisted processes, with
an explicit environment and no shell expansion. The local account and configured
programs are trusted. Device keys are hashed, revocable and bound to their registered
servers. Avoid secrets in process arguments/config committed to source control.
CLI credentials use a native store by default, an explicit 0600 file fallback,
origin binding for saved agent keys and no redirect forwarding.

See the [threat model](docs/threat-model.md), [limits](docs/limits.md),
[connector boundaries](docs/connectors.md), and [live checks](docs/live-checks.md).
Report regressions in these boundaries privately.
