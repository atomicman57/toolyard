# Toolyard

One MCP endpoint for your servers: per-agent scopes, an encrypted credential vault,
exact-argument human approval, and an audit trail.

**v0.1.0 release candidate.** Implemented and tested locally; no tag, published npm
package or public demo deployment is claimed. Production routes remain disabled by
default. [Release gates](docs/release-checklist.md) include deployed TLS/framing and
OpenNext checks before real credentials are connected.

## Why

Register a server once, then give each agent a profile containing only the tools it
needs. Downstream credentials stay on the gateway. A tool whose definition changes
is quarantined until reviewed. Money, messaging and destructive actions can require
a human to approve the exact tool and arguments before one execution.

Toolyard contains untrusted tool instructions through policy and approval. It does
not detect prompt injection or make an untrustworthy provider safe.

## Quickstart

Use Node 24 and pnpm 12.29.0. All tests use local synthetic services:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm exec playwright install chromium
pnpm test:e2e
pnpm db:generate
pnpm peers check
pnpm pack:cli
```

The final command builds `artifacts/toolyard-0.1.0.tgz` locally. It does not publish
anything. Install that archive locally with your package manager or run
`node packages/cli/dist/main.js --help` after building. The archive bundles the CLI
and SDKs; native keychain integration is optional and has an explicit file fallback.

To self-host, follow [deployment configuration](docs/deployment.md):

1. Prepare separate private gateway/dashboard configurations and provision D1, KV,
   queues/DLQ and the required Durable Object and rate-limit bindings.
2. Apply committed migrations in order, provision one opaque workspace, and set
   the vault keyring and owner-secret bindings through the secret manager.
3. Build OpenNext and inspect actual Wrangler dry-run output for both Workers.
4. Deploy a restricted preview only when authorized, run the [live checks](docs/live-checks.md)
   and preview authentication/CSP checks, then explicitly enable the two gateway gates.
5. Enroll an owner passkey, register a synthetic server, approve its definition,
   create a profile and scoped agent, and verify the SDK/approval/audit journey.

Those are operator deployment instructions, not steps executed by this repository.
Keep the public synthetic demo in a separate project with no owner credentials.

Once your own gateway is configured:

```sh
toolyard login https://gateway.example < owner-token.txt
toolyard agents issue coding-agent
toolyard config cursor --origin https://gateway.example
toolyard servers
```

Assign profiles in the owner console before use. Login and agent keys use the native
OS credential store by default; keys are not printed by the CLI. See [CLI commands,
client configuration and fallback storage](docs/cli.md). Supported snippets: Cursor,
Claude Desktop, Claude Code, Codex, VS Code and Gemini CLI. Remote clients can also
use the gateway's OAuth discovery and owner consent.

## What is included

| Area          | v0.1.0 behavior                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Registry      | Remote none/bearer/header/OAuth servers; local stdio through an outbound connector; sync, health and circuit breaker            |
| Policy        | Deny by default; profiles with allow/deny/approve; deterministic prefixed names; owner-set risk beats annotations               |
| Pinning       | Canonical definition fingerprints, reviewable diffs, quarantine on drift, live recheck before calls and after approval waits    |
| Credentials   | AES-GCM envelopes bound to workspace/server/field; separate agent and downstream OAuth; refresh rotation and single-flight      |
| Approvals     | Hold up to 25 seconds, then structured pending; ten-minute expiry; exact arguments and fingerprint; one execution claim         |
| Audit         | Hash-chain D1 journal, durable approval outbox, queue retries/DLQ, OTLP JSON spans, signed HookRelay-compatible notifications   |
| Owner console | Next.js App Router/OpenNext; passkeys, registry/profiles/agents, approvals, audit JSON/CSV, health and generated configurations |
| Connector     | Outbound authenticated WebSocket, explicit local process allowlist, reconnect/backoff and revocable device keys                 |
| Demo          | Isolated one-hour synthetic workspaces, fake injected-mail/transfer story and rug pull; no external networking                  |

![Synthetic approval inbox](docs/media/approvals.png)

## Architecture and security

A Cloudflare Worker authenticates MCP requests and evaluates deterministic policy.
Scoped D1 repositories own persistence. A workspace RegistryCoordinator serializes
registry changes, OAuth refresh and audit writes; ApprovalDO owns approval claims;
ConnectorHub owns outbound local-server sockets. Queues complete audit/telemetry
exports. The dashboard calls the gateway through a service binding and has no D1
binding. Owner browser sessions, owner API credentials and agent credentials are
separate authorities.

Read the [threat model](docs/threat-model.md), [security policy](SECURITY.md),
[design decisions](docs/adr/0001-why-toolyard.md), [protocol matrix and conformance
baseline](docs/protocol-support.md), [limits](docs/limits.md), and
[OAuth details](docs/oauth.md). This is a single-owner gateway, not a multi-tenant
SaaS. No resources/prompts aggregation, LLM routing, A2A or protocol translation.

Pinned public egress has a material Workers TLS rollout risk and cannot connect to
Cloudflare-fronted upstream addresses. [ADR-0003](docs/adr/0003-pinned-egress-adapter.md)
explains the limitation and the required live gate. Do not silently fall back to
unpinned fetch. OpenNext Node middleware is experimental; preview checks remain
mandatory. No blanket security or complete MCP-conformance certification is claimed.

## Demo and measurements

[Run the synthetic visitor journey](docs/demo.md) locally with `pnpm test:e2e`.
A public URL, deployed recording and deployed latency measurement await authorized
preview deployment. The committed [local benchmark](docs/verification/local-benchmark.json)
contains 50 samples per route after warmup, runtime and methodology. It measures
local Miniflare synthetic traffic with no audit exporter; it is not internet latency
or production overhead. Reproduce it with `pnpm bench:local`.

The console's [local Lighthouse evidence](docs/verification/dashboard-accessibility.json)
records 100/100 accessibility; the browser test gates at 90. Local evidence does not
replace checking the deployed site.

## Prior art

- [IBM ContextForge](https://github.com/IBM/mcp-context-forge): enterprise gateway needs and broader protocol integration.
- [MCPJungle](https://github.com/mcpjungle/MCPJungle): straightforward self-hosted MCP management.
- [1MCP](https://github.com/1mcp-app/agent): consolidating servers for coding agents.
- [MetaMCP](https://github.com/metatool-ai/metamcp): related aggregation and namespace work.

These projects inform the design; no code is copied from them. Toolyard's narrower
focus is argument-bound approval, definition quarantine, encrypted downstream
credentials and an outbound local connector. Choose based on your trust model.

## Development and roadmap

[Development](docs/development.md), [e2e](docs/e2e.md),
[changelog](CHANGELOG.md), and [release checklist](docs/release-checklist.md).
Later: resource/prompt aggregation, per-day budgets, archive/retention tooling,
step-up consent and additional client integrations. Changes must preserve scoped
storage, migration lineage, local deterministic tests and the fail-closed gates.

[MIT license](LICENSE).
