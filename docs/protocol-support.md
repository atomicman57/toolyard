# Protocol support: v0.1.0 candidate

The gateway factory uses Hono and `agents/mcp/server`'s stateless
`createMcpHandler`. API-key authentication runs before every MCP request. Browser
Origin validation remains in the Agents handler; private zero-TTL list hints and
HTTP `Cache-Control: no-store` prevent sharing agent-specific catalogs.

Naming, fingerprints and policy come from `@toolyard/core`
([ADR-0004](adr/0004-core-semantics.md)). The production entry composes core,
OAuth, approvals, vault, pinned egress, audit and connector routing. It remains
503/no-store unless both explicit enable gates and all required configuration are
present. See [deployment](deployment.md). Downstreams support none/bearer/header/
OAuth HTTP and allowlisted stdio through the outbound connector. Agent keys and
[OAuth 2.1](oauth.md) are separate from downstream credentials. Approval-required
tools are visible when policy permits; calls hold briefly or return structured
pending, and an exact approved retry executes once. Owner APIs list and decide.

## Executed checks

`pnpm check` runs SDK integration and the official conformance active server suite
in CI. The integration bundles actual gateway and fake downstream code into two
local workerd Workers with ephemeral D1 and a service binding. No live provider or
Cloudflare account is used. Test keys and downstream credentials are fake.

| Path                                      | Verification                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Agent SDK auto negotiation (2026-07-28)   | Sorted prefixed tools/list, private zero-TTL hint, tools/call                                                             |
| Agent SDK legacy negotiation (2025-11-25) | Same list/call through stateless legacy compatibility                                                                     |
| API keys                                  | Missing/malformed/unknown/other-workspace keys rejected; revocation affects next request                                  |
| OAuth 2.1                                 | SDK client discovery, registration, metadata documents, PKCE, rotation, revocation and consent                            |
| Isolation                                 | Concurrent allowed/denied agents retain distinct request state; guessed/denied tools return not found                     |
| Credential boundary                       | Fake downstream accepts only its own bearer; failure responses contain neither credential                                 |
| Production entry                          | Actual Wrangler bundle checked in local workerd; missing configuration fails 503; configured SDK/metadata/owner paths run |

## Conformance baseline

Pinned runner: `@modelcontextprotocol/conformance` 0.1.16. It exercises 2025-era
behavior; it does not certify the 2026 protocol. All active server scenarios run
against the real local gateway through a loopback-only bridge that inserts the
fake test API key. `tests/conformance-baseline.yaml` lists exact expected failures
and warnings. The runner rejects unexpected failures and stale baseline entries.
These are deliberate scope gaps, **not a claim of full MCP conformance**:

| Pinned scenarios                                                                                                                                                                                                                                         | Reason                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `logging-set-level`                                                                                                                                                                                                                                      | Logging capability not exposed; no downstream log forwarding in gateway v0                                                                                                                                                                                                |
| `completion-complete`                                                                                                                                                                                                                                    | Completion capability not exposed (tools-only v0.1)                                                                                                                                                                                                                       |
| `tools-call-simple-text`, `tools-call-image`, `tools-call-audio`, `tools-call-embedded-resource`, `tools-call-mixed-content`, `tools-call-with-logging`, `tools-call-error`, `tools-call-with-progress`, `tools-call-sampling`, `tools-call-elicitation` | Runner calls unprefixed reference-server fixture names. Toolyard exposes prefixed, policy-filtered fake tools and intentionally returns not found for these names; direct prefixed list/call is verified separately. Logging, sampling and elicitation are not forwarded. |
| `elicitation-sep1034-defaults`, `elicitation-sep1330-enums`                                                                                                                                                                                              | No elicitation bridge; not an approval implementation                                                                                                                                                                                                                     |
| `server-sse-multiple-streams`                                                                                                                                                                                                                            | Runner warns because stateless gateway deliberately provides no session ID                                                                                                                                                                                                |
| `resources-list`, `resources-read-text`, `resources-read-binary`, `resources-templates-read`, `resources-subscribe`, `resources-unsubscribe`                                                                                                             | Resource aggregation explicitly outside v0.1                                                                                                                                                                                                                              |
| `prompts-list`, `prompts-get-simple`, `prompts-get-with-args`, `prompts-get-embedded-resource`, `prompts-get-with-image`                                                                                                                                 | Prompt aggregation explicitly outside v0.1                                                                                                                                                                                                                                |

Initialization, ping, tools-list and DNS-rebinding checks have no expected-failure
exemption. Results are written under `coverage/conformance` and uploaded with the
existing CI coverage artifact. The SDK list/call tests are mandatory even where
reference-fixture call scenarios are pinned. Connector/stdio, subscriptions,
approvals, audit and platform limits have additional local SDK/Worker/browser tests. The runner authenticates with
an API key; OAuth is tested with the official SDK client instead.

## Version decision

Agents 0.36.2 declares an exact `@modelcontextprotocol/server` 2.4.0 peer. All direct
SDK packages are therefore pinned to 2.4.0, rather than the blueprint's proposed
2.5; `pnpm peers check` must be clean, and CI enforces it. Application compilation stays TypeScript 7.
The Agents handler needs `AsyncLocalStorage`, which is the only Node API in the
bundle, so the Worker enables the narrower `nodejs_als` flag instead of
`nodejs_compat`. The integration suite runs the gateway with that flag. Redirects use
manual mode and are rejected, avoiding both credential forwarding and dependence
on the runtime's optional `fetch_redirect_error` flag.

References: [Agents handler](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/),
[MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk),
[conformance runner](https://github.com/modelcontextprotocol/conformance).
