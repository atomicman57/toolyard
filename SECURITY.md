# Security policy

Toolyard is an early scaffold, not a production-ready gateway. Do not connect
real services, credentials, money-moving tools, or personal data at this stage.
No version has a security support commitment yet.

## Reporting a vulnerability

Use the repository's **Security → Report a vulnerability** private
reporting flow when available. Do not put exploit details, credentials, personal
data, or tokens in a public issue. If private reporting is unavailable, open a
minimal public issue requesting a private reporting channel without sensitive
details. There is no promised response time at this stage.

## Deployment boundary

The public demo must never hold a real credential. The owner's real deployment
must use a separate private Cloudflare account/project that the demo pipeline
cannot deploy to. Real connectors are deferred until after v0.1.0. Demo servers
must be fake and use synthetic data only. Blocking their outbound network is a
planned deployment control, not a property enforced by this documentation scaffold.
The implementation must include an egress-denial test before claiming isolation.

## Planned controls

Deny by default; workspace-scoped repositories; separate owner sessions and MCP
credentials; encrypted downstream secrets with no token passthrough; argument-bound,
single-use, expiring approvals; definition quarantine; and redacted audit records.
These are requirements for future PRs, not controls implemented by this scaffold.
The project owner will author the detailed threat model before security signoff.

## Open threat-model questions

The owner will resolve these before security signoff:

- SSRF/egress control: how are destinations validated, DNS rebinding handled, and
  outbound access denied for fake demo servers? Which tests prove enforcement?
- Rate limits: what per-agent, owner, connector, and global budgets apply, and
  how are distributed limits and approval-queue exhaustion handled?
- Vault key custody: who holds encryption keys, and how are rotation, recovery,
  and separation from stored ciphertext managed?
- Audit-log retention: how long are redacted records retained, who may read or
  delete them, and how are deletion and backup policies enforced?

Server URLs are checked at repository creation: HTTPS on port 443 only, no URL
credentials or fragments, no local hostnames (`localhost`, `.local`, `.lan`,
`.corp`, `.internal`, `home.arpa`, single labels) or non-public literal IPs
(including mapped IPv6 and numeric IPv4 aliases). This is the same lexical rule
the proxy applies before dialing; one test table checks both. DNS is not resolved
during admission. The future outbound HTTP
transport must independently block private resolved addresses and revalidate
redirects on every connection to prevent DNS rebinding. Admission alone is not
an outbound network sandbox.

Workspace scopes are accepted only when issued by this module; the factory is
still trusted code and must be called only after authentication. The SQL import
checker is a development guard with documented limits, not runtime authorization.

## Gateway v0 acceptance criteria

- Three Workers rate limiters, each keyed by workspace and never by the bearer,
  so rotating unknown keys can't escape a budget. `CLIENT_LIMITER` runs before
  any D1 read, including for unknown keys, and bounds database load per client.
  `AUTH_LIMITER` is strict and is charged only by missing, malformed or rejected
  credentials. `AGENT_LIMITER` is looser and charged per authenticated agent.
  Client keys use the trusted `CF-Connecting-IP`: the address for IPv4 (including
  IPv4-mapped IPv6), the /64 for IPv6. A missing or invalid address returns 503
  instead of sharing an "unknown" bucket. Direct self-hosted proxies must
  overwrite `CF-Connecting-IP`. A 429 carries `Retry-After` equal to the limiter
  period. A missing or failing binding returns 503. Budgets live in
  `wrangler.jsonc`, and the deployment owner tunes them.
- Every MCP response, including successful responses, carries `no-store`. The
  `Bearer` scheme is matched case-insensitively (RFC 9110), so `bearer` and
  `BEARER` work. The key is matched exactly: its `ty_test_`/`ty_live_` prefix and
  body are case-sensitive and hashed byte for byte. Stored prefixes are exactly
  12 characters. Catalogs allow only standard tool definition fields.
- Limits: 256 tools, 64 KiB arguments, 65 KiB request envelope, 1 MiB upstream
  response (counted while reading); 5-second list cache, at most 64 entries per
  gateway instance. Authentication, policy and credential validity are rechecked
  even on cache hits. A cache hit saves only the downstream `tools/list` call:
  each MCP request still opens its own authenticated downstream session (connect
  and initialize) before policy filtering runs. Registry pinning supersedes this
  short cache in item 5.
- Request `_meta` and agent credentials are never sent downstream; only the tool
  name and arguments are. Tool results, including `isError` results and any
  result `_meta`, pass back to the agent unchanged, within the 1 MiB cap.
- Outbound requests require `PinnedEgress`: lexical HTTPS/host/port admission,
  public resolved-address checks on **every request**, and connection pinning to
  the validated addresses with TLS hostname verification. Missing composition
  fails closed. Generic Workers fetch cannot prove pinning and is not an adapter.
  `createPinnedEgress` is the adapter
  ([ADR-0003](docs/adr/0003-pinned-egress-adapter.md)). It passes the
  `checkPinnedEgress` harness and local workerd tests, and must pass the
  [live checks](docs/live-checks.md) on the deployed runtime before use
  ([#20](https://github.com/atomicman57/toolyard/issues/20)).
- Every 3xx response (300-399, including 304) is rejected, as are
  public-to-public redirects. The transport never sends conditional requests, so
  a 304 is as unexpected as a redirect. There is no
  implicit credential forwarding. Any future redirect support must revalidate
  URL, all resolved addresses and pinned connection on **every hop**, limit hops,
  and strip credentials on origin changes before it can be enabled. DNS admission
  followed by an unconstrained second lookup is explicitly unacceptable.

Regression tests cover public/private mixed resolutions, cloud metadata addresses
(169.254.169.254, 100.100.100.200, fd00:ec2::254) as literals and as resolved
answers, IPv4-mapped IPv6, resolved IPv6 pins, DNS rebinding between requests, IP
aliases, local names, ports, every 3xx status, malformed JSON, empty and
non-empty batches, `isError` passthrough, each rate-limit budget, unauthenticated GET/OPTIONS, oversized bodies/results, expired and
undecryptable credentials, two enabled servers and the real fail-closed entry.

## Registry composition

See [registry boundaries and operations](docs/registry.md). Only trusted owner
sessions authorize registry writes. Definition approval is exact-version CAS;
all executable fingerprint/policy semantics remain injected owner contracts.
The workspace Durable Object is the sole writer and fan-out coordinator. SSE
notifications contain no definitions or names, have bounded buffers/lifetimes,
and trigger policy-filtered refetches. Object restarts disconnect streams; no
notification replay or exactly-once delivery is promised. Live definition checks
on calls bypass the short v0 catalog cache. History retention and an operational
production egress adapter remain prerequisites for real-service deployment.

## Profiles and API keys

[Profiles and agent administration](docs/profiles-and-agents.md) use the same
independent owner-session boundary and workspace coordinator. Full random agent
keys are returned once, never logged or stored in D1. Agent listings omit hashes.
Per-request rule snapshots are loaded after authentication; no membership or
identity cache crosses requests. Rules are evaluated by
`@toolyard/core` ([ADR-0004](docs/adr/0004-core-semantics.md)).
Deny/approve decisions never reach a downstream call. Revocation takes effect on
the next request and closes notification streams; it does not cancel calls
already in flight. Composite foreign keys prohibit cross-workspace memberships.

## OAuth and owner sign-in

[ADR-0005](docs/adr/0005-agent-oauth-and-owner-sign-in.md). The gateway issues tokens
for itself only: 15-minute access tokens bound to its `/mcp` URL, and refresh tokens
that rotate. PKCE with S256 is required of every client. A grant belongs to one agent,
whose state in D1 is checked on every request, so revoking the agent ends OAuth access
at once even while KV still holds the grant. The owner signs in with a random 256-bit
token stored only as a hash. The session cookie it sets is honoured by the consent
pages alone, never by `/admin` or `/mcp`. Consent handles work once, in the browser
that opened them; forms need the gateway's own `Origin`; pages run no scripts and
refuse framing. An agent's token is never sent to a downstream server.

Refresh tokens rotate on every use and expire **seven days from consent**, without
sliding renewal. Reuse revokes the grant: the gateway keeps a hash of every refresh
token it issues, and one that it issued but that no longer works ends the whole grant,
access tokens included. The previous token still works until its successor is first
used, so a lost response isn't a lockout. A thief who replays it in that window
displaces the client's token, and the client's next refresh then revokes both.
Detection reads Workers KV, so a replay from another location can go unseen for up to
about a minute; the seven-day lifetime bounds what that can cost. Revoke the agent at
once if you suspect a leak: that takes effect on the next request.

The pinned adapter's 1 MiB response cap applies to the entire body, including long
SSE streams; reconnect/refetch when the stream ends. `startTls` hostname support is
unverified on the deployed runtime: the live checks must pass before enabling real
traffic, and after runtime changes; local tests alone do not authorize enabling it.

Agents choose their own operation IDs, so undecided approvals are capped: 16 per agent
and 256 per workspace (`LIMITS`). Past that the agent gets a clear error and nothing is
stored; retrying an existing request still works. Authorization is checked again after
the hold and **before** an approval is spent, so a revoked agent or a changed policy
leaves it unspent. The owner's list carries decrypted arguments and is always
`Cache-Control: no-store`.

An approval expires after ten minutes. Its record, its events and any undelivered
notification are deleted seven days after that. An identical call made later starts a
new request that needs a new decision; it can never reuse the old one. Export anything
you need to keep for longer.
