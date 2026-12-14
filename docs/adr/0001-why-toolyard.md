# ADR-0001: Why build Toolyard?

Status: accepted for project scope; implementation is pending.

## Context

A single owner may use many agents and MCP servers. Repeated setup spreads
credentials and gives agents more access than their tasks require. Some tools
can send messages, delete data, or spend money. A gateway must contain the damage
from untrusted callers, tool descriptions, and tool results.

## Decision

Build a small, self-hosted, approval-first MCP gateway. Prioritize per-agent
profiles, encrypted per-server credentials that never pass through to agents,
approval bound to exact arguments, definition fingerprinting and quarantine,
and an auditable request path. Use Cloudflare Workers, D1, Durable Objects, and
Queues with a Next.js 16 dashboard via OpenNext. Detailed hosting tradeoffs belong
in ADR-0002 with PR 3; OAuth and approval semantics belong in the owner's later ADRs.

Contain prompt injection through least privilege and owner approval rather than
claiming to detect it. The public demo uses only fake servers and synthetic data.
Real connectors begin after v0.1.0 in a separate private owner deployment.

## Alternatives and sources

- [IBM ContextForge](https://github.com/IBM/mcp-context-forge): consider it for enterprise gateway requirements and broader protocol integration.
- [MCPJungle](https://github.com/mcpjungle/MCPJungle): consider it for straightforward self-hosted MCP server management.
- [1MCP](https://github.com/1mcp-app/agent): consider it for consolidating MCP servers for coding agents.
- [MetaMCP](https://github.com/metatool-ai/metamcp): related work on MCP aggregation and namespaces. Toolyard will enforce workspace authorization in one scoped repository layer.

These projects inform the design; no code is copied from them. Toolyard's planned focus is argument-bound approval, definition quarantine, an outbound local connector, encrypted downstream credentials, and a small auditable codebase. These are goals, not claims of shipped functionality or superiority.

## Non-goals

- Not a multi-tenant SaaS: one owner per deployment. `workspace_id` scopes data and ephemeral demo sandboxes, not seats.
- Not an MCP server registry or marketplace; no automatic installation of third-party servers.
- No A2A, REST-to-MCP, or gRPC translation.
- No LLM inside the gateway: no smart routing or AI guardrail model. Policy is deterministic code.
- No prompt or resource aggregation in v0.1; tools only.
- No Kubernetes or Helm. Cloudflare is the only v0.1 deploy target; Node/Docker comes later.
- No prompt-injection detector. Defense is containment, scoping, and approval.

## Consequences

A focused codebase can make policy and approval decisions easier to inspect.
It also creates maintenance obligations around OAuth, retries, protocol changes,
cryptography, and deployment safety. Existing gateways should be preferred when
they already satisfy the user's needs. No production-readiness claim is made.

The owner writes core policy/canonicalization/naming (PR 2), both OAuth directions
(PR 7), approvals (PR 8), and the threat model. Other work must preserve those
boundaries. Tests and independent review must precede security claims.
