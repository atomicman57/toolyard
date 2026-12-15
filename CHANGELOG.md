# Changelog

## 0.1.0 — release candidate (unreleased)

- Pin the transitive Terser source-map disclosure fix while keeping Wrangler at
  the required 4.173.1.
- Strict TypeScript MCP gateway on Workers with scoped D1 repositories, encrypted
  credential envelopes and deterministic names, fingerprints, risk and policy.
- Registry sync, approved definition diffs/quarantine, change notifications, health
  checks, circuit breaker and revoked-agent state cleanup.
- Agent keys and MCP OAuth 2.1 with PKCE S256/audience binding, consent, rotation and
  revocation; separate downstream OAuth with encrypted tokens and single-flight refresh.
- Exact-argument, expiring, single-use human approvals with owner API/inbox, durable
  events and HookRelay-compatible signed notifications.
- Hash-chain audit, queues/outbox retries/DLQ, OTLP JSON tracing, per-agent/tool
  limits, server concurrency budgets and strict pinned-egress/framing checks.
- Next.js owner console with passkeys, safe definition rendering, profiles/keys,
  approval decisions, audit export, health and six client configuration formats.
- Outbound WebSocket connector for local allowlisted stdio servers; native-store CLI
  credentials, explicit private-file fallback and locally packable standalone CLI.
- Synthetic one-hour isolated demo workspaces; SDK, browser, mock-OAuth, connector,
  framing and conformance-baseline tests, plus local accessibility/benchmark evidence.

Behaviour to know before upgrading a source checkout:

- Revoked agents and their key trail are deleted 30 days after revocation. Export what
  you need to keep; the audit journal is not affected.
- OAuth refresh tokens last seven days from consent, and reusing a spent one revokes
  the grant. Agents connected through OAuth sign in again each week.
- Approval records are deleted seven days after they expire. Undecided approvals are
  capped at 16 per agent and 256 per workspace, and one agent can hold at most four of
  a server's eight call slots.
- An `APPROVAL_WEBHOOK_SECRET` that starts with `whsec_` is now base64-decoded after the
  prefix, as Standard Webhooks specifies, instead of used as raw text. Receivers must
  decode it the same way. Other raw secrets still work. With `APPROVAL_WEBHOOK_URL` set, a missing or
  malformed secret keeps the gateway disabled.

Production remains config-gated and disabled by default. Deployed pinned-egress and
OpenNext middleware checks, preview demo/recording and deployment benchmarks remain
operator gates. No deployment, npm publish, tag or release is performed by this entry.
See [release checklist](docs/release-checklist.md) and [security policy](SECURITY.md).
