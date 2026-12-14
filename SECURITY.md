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
