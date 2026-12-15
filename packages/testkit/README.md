# @toolyard/testkit

Fake HTTP MCP server for local workerd tests. Its bearer and data are deliberately
fake. It performs no outbound calls. Tests bundle `src/fake-http.ts` and connect
it to the gateway through a local service binding.

`checkPinnedEgress(create)` is the contract harness for `PinnedEgress` adapters
([ADR-0003](../../docs/adr/0003-pinned-egress-adapter.md)). It injects an observed
`connect()` and fails if the adapter dials outside the supplied addresses or off
port 443, skips STARTTLS, names any TLS server other than the URL host, writes
before the upgrade, alters the response, or follows a redirect. Production
adapters must pass it before they are composed.

See [protocol support](../../docs/protocol-support.md) for coverage and gaps.
