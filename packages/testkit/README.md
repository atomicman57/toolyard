# @toolyard/testkit

Fake HTTP MCP server for local workerd tests. Its bearer and data are deliberately
fake. It performs no outbound calls. Tests bundle `src/fake-http.ts` and connect
it to the gateway through a local service binding.

See [protocol support](../../docs/protocol-support.md) for coverage and gaps.
