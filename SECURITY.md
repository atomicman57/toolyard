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

Server URLs are checked at repository creation: HTTPS only, no URL credentials,
no local hostnames or non-public literal IPs (including mapped IPv6 and numeric
IPv4 aliases). DNS is not resolved during admission. The future outbound HTTP
transport must independently block private resolved addresses and revalidate
redirects on every connection to prevent DNS rebinding. Admission alone is not
an outbound network sandbox.

Workspace scopes are accepted only when issued by this module; the factory is
still trusted code and must be called only after authentication. The SQL import
checker is a development guard with documented limits, not runtime authorization.

## Gateway v0 acceptance criteria

- `AUTH_LIMITER` runs before any D1 authentication read, including unknown keys.
  Its key uses the trusted Cloudflare client IP and workspace, never the bearer.
  Direct self-hosted proxies must overwrite `CF-Connecting-IP`. A missing/failing
  binding returns 503. Distributed quotas are configured by the deployment owner.
- Every MCP response, including successful responses, carries `no-store`. Bearer
  schemes are case-insensitive; keys retain case-sensitive hashes. Prefixes are
  exactly 12 characters. Catalogs allow only standard tool definition fields.
- Limits: 256 tools, 64 KiB arguments, 65 KiB request envelope, 1 MiB upstream
  response (counted while reading); 5-second list cache, at most 64 entries per
  gateway instance. Authentication, policy and credential validity are rechecked
  even on cache hits. Registry pinning supersedes this short cache in item 5.
- Outbound requests require `PinnedEgress`: lexical HTTPS/host/port admission,
  public resolved-address checks on **every request**, and connection pinning to
  the validated addresses with TLS hostname verification. Missing composition
  fails closed. Generic Workers fetch cannot prove pinning and is not an adapter.
  The runtime adapter remains a deployment prerequisite; tests use a synthetic
  service binding and do not establish safety of an arbitrary production adapter.
- All redirects are rejected, including public-to-public redirects. There is no
  implicit credential forwarding. Any future redirect support must revalidate
  URL, all resolved addresses and pinned connection on **every hop**, limit hops,
  and strip credentials on origin changes before it can be enabled. DNS admission
  followed by an unconstrained second lookup is explicitly unacceptable.

Regression tests cover public/private mixed resolutions, DNS rebinding between
requests, IP aliases, local names, ports, every HTTP redirect status, malformed
JSON/batches, unauthenticated GET/OPTIONS, oversized bodies/results, expired and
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
identity cache crosses requests. Rule evaluation remains injected owner core.
Deny/approve decisions never reach a downstream call. Revocation takes effect on
the next request and closes notification streams; it does not cancel calls
already in flight. Composite foreign keys prohibit cross-workspace memberships.
