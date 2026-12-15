# @toolyard/proxy

Official MCP SDK HTTP client with auto protocol discovery/legacy fallback,
request-scoped lifetime, caller cancellation and no redirect following. Receives
only the gateway's downstream credential; agent tokens never enter this API.
Transport errors are typed and sanitized. Routing callback errors remain the
caller's responsibility. Catalog pagination and duplicate names fail closed.

Worker integration exercises real SDK traffic through a local fake server. See
[protocol support](../../docs/protocol-support.md). Circuit breaking, stronger URL
validation, concurrency limits and byte caps are later plan items.
