# @toolyard/proxy

Official MCP SDK HTTP client with auto protocol discovery/legacy fallback,
request-scoped lifetime, caller cancellation and no redirect following. Receives
only the gateway's downstream credential; agent tokens never enter this API.
Transport errors are typed and sanitized. Routing callback errors remain the
caller's responsibility. Catalog pagination and duplicate names fail closed.

`createPinnedEgress` is the deployment egress adapter: DNS over HTTPS on every
request, TCP to a validated address, TLS verified for the URL's hostname, and a small
strict HTTP/1.1 client (`src/http1.ts`).
[ADR-0003](../../docs/adr/0003-pinned-egress-adapter.md) has the design and the
runtime behavior still to be confirmed on a deployment.

Worker integration exercises real SDK traffic through a local fake server. See
[protocol support](../../docs/protocol-support.md). Circuit breaking lives in the
registry coordinator.
