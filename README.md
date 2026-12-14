# Toolyard

One MCP endpoint for all your servers. Per-agent scopes, an encrypted vault,
human approval for risky tools, and a full audit trail.

**Status: planning and scaffolding.** No gateway, dashboard, CLI, hosted demo,
security guarantees, conformance results, or benchmarks have shipped yet.

## Why

Repeatedly wiring servers into each agent spreads credentials and broad permissions.
Toolyard aims to connect servers once and expose only approved tools to each agent.
Risky calls should wait for owner approval bound to their exact arguments. Changed
tool definitions should be quarantined, and each call should leave an audit trail.

## Planned architecture

Strict TypeScript throughout. A Cloudflare Worker handles Streamable HTTP MCP,
authentication, deterministic policy, routing, and the admin API. D1 with Drizzle
holds scoped data and vault ciphertext; Durable Objects coordinate approvals,
connector sockets, and token refresh; Queues carry audit and telemetry events.

The dashboard will use **Next.js 16 App Router on Cloudflare Workers via
[OpenNext](https://opennext.js.org/cloudflare)**. It calls the gateway through a
service binding and never accesses D1 directly. Dashboard sessions and agent
credentials are separate. Local stdio servers use an outbound-only connector.
No Cloudflare resources are provisioned by this scaffold.

## Non-goals

- Not a multi-tenant SaaS: one owner per deployment. `workspace_id` scopes data and ephemeral demo sandboxes, not seats.
- Not an MCP server registry or marketplace; no automatic installation of third-party servers.
- No A2A, REST-to-MCP, or gRPC translation.
- No LLM inside the gateway: no smart routing or AI guardrail model. Policy is deterministic code.
- No prompt or resource aggregation in v0.1; tools only.
- No Kubernetes or Helm. Cloudflare is the only v0.1 deploy target; Node/Docker comes later.
- No prompt-injection detector. Defense is containment, scoping, and approval.

## Prior art

- [IBM ContextForge](https://github.com/IBM/mcp-context-forge): consider it for enterprise gateway requirements and broader protocol integration.
- [MCPJungle](https://github.com/mcpjungle/MCPJungle): consider it for straightforward self-hosted MCP server management.
- [1MCP](https://github.com/1mcp-app/agent): consider it for consolidating MCP servers for coding agents.
- [MetaMCP](https://github.com/metatool-ai/metamcp): related work on MCP aggregation and namespaces. Toolyard will enforce workspace authorization in one scoped repository layer.

These projects inform the design; no code is copied from them. Toolyard's planned focus is argument-bound approval, definition quarantine, an outbound local connector, encrypted downstream credentials, and a small auditable codebase. These are goals, not claims of shipped functionality or superiority.

## Roadmap and contribution boundaries

1. PR 0: scope, prior art, ADR-0001, and security reporting policy.
2. PR 1: pnpm/Turborepo workspace, strict TypeScript, Biome, Vitest, and CI.
3. PRs 2–14: core, storage/vault, gateway, registry, profiles, OAuth, approvals,
   events, hardening, dashboard, local connector, CLI configuration, and public demo.

**PRs 2 (core), 7 (OAuth), and 8 (approvals) are reserved for the project owner.**
The threat model is also owner-authored. Scaffolding must not implement these areas.
Real connectors and real credentials are deferred until **after v0.1.0**, in a
separate private owner deployment. The public demo will use fake servers only.

See [ADR-0001](docs/adr/0001-why-toolyard.md) and [SECURITY.md](SECURITY.md).
No performance numbers or completed-feature claims until measured and committed.

## Development

See [development commands and scaffold boundaries](docs/development.md).

## License

[MIT](LICENSE).
