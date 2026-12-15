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

Production remains config-gated and disabled by default. Deployed pinned-egress and
OpenNext middleware checks, preview demo/recording and deployment benchmarks remain
operator gates. No deployment, npm publish, tag or release is performed by this entry.
See [release checklist](docs/release-checklist.md) and [security policy](SECURITY.md).
