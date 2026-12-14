# @toolyard/gateway

Hono Worker gateway factory with per-request API-key auth, private deterministic
MCP tool lists, injected core decisions and a bearer HTTP downstream through the
vault. See [protocol support](../../docs/protocol-support.md) for tests and precise
gaps. `pnpm check` runs local workerd/D1 integration and official conformance with
an explicit baseline; nothing is deployed.

`createGateway` requires trusted workspace scope, a versioned keyring, and owner
issue [#2](https://github.com/atomicman57/toolyard/issues/2)'s implementation of the
type-only `GatewayCore`. The default Worker deliberately returns 503 until that
composition exists. Fake naming/policy lives only in tests. OAuth and approval
logic are reserved for owner issues #3 and #4.
