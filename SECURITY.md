# Security policy

Toolyard is an early scaffold, not a production-ready gateway. Do not connect
real services, credentials, money-moving tools, or personal data at this stage.
No version has a security support commitment yet.

## Reporting a vulnerability

Use the repository's **Security → Advisories → Report a vulnerability** private
reporting flow when available. Do not put exploit details, credentials, personal
data, or tokens in a public issue. If private reporting is unavailable, open a
minimal public issue requesting a private reporting channel without sensitive
details. There is no promised response time at this stage.

## Deployment boundary

The public demo must never hold a real credential. The owner's real deployment
must use a separate private Cloudflare account/project that the demo pipeline
cannot deploy to. Real connectors are deferred until after v0.1.0. Demo servers
must be fake, have no outbound network, and use synthetic data only.

## Planned controls

Deny by default; workspace-scoped repositories; separate owner sessions and MCP
credentials; encrypted downstream secrets with no token passthrough; argument-bound,
single-use, expiring approvals; definition quarantine; and redacted audit records.
These are requirements for future PRs, not controls implemented by this scaffold.
The project owner will author the detailed threat model before security signoff.
