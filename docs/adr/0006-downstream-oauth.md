# ADR-0006: Downstream OAuth grants belong to one registered server

Status: accepted; verified locally against a mock authorization server.

The gateway is an OAuth client independently of its agent-facing authorization
server. An agent token is never sent downstream. Discovery and every registration,
code exchange and refresh use the pinned egress adapter, with a bounded deadline.
The official MCP SDK implements discovery and OAuth wire formats. PKCE S256 is
mandatory. The canonical resource is sent on authorization and token requests,
even when the server has no protected-resource metadata. A present callback issuer
must match the recorded issuer byte for byte; a promised but missing issuer fails.
See the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).

The owner starts a connection through the admin API and finishes with an owner
browser session. Client metadata documents are preferred, then dynamic
registration. Explicit pre-registered client details override discovery's choice.
State is random, stored as a hash, single-use and expires in ten minutes. The
verifier and any client secret in Durable Object storage are envelope encrypted.
Authorization and token endpoints are frozen at initiation; refresh never
rediscovers where to send a credential.

Access tokens, refresh tokens and client secrets are sealed separately in D1 with
workspace/server/field AAD. Admin responses expose only credential status. Errors
and logs contain fixed outcome codes, never provider text or credentials. Moving
a server invalidates its connection. Disconnect forgets local credentials; it does
not promise revocation at an upstream which may offer no revocation endpoint.

The workspace RegistryCoordinator is also the refresh single writer. Network I/O
runs outside its write queue; concurrent callers share one promise per server.
D1 compare-and-swap on the previous refresh envelope prevents a late response
restoring a disconnected or replaced grant. Transient failures retain credentials
and impose a five-second cooldown; invalid grants are forgotten. A 401 can trigger
one refresh and retry. Twenty concurrent calls across two Worker isolates are
covered locally. A crash after a remote rotation but before persistence can still
require owner reconnection; retrying a single-use token cannot repair that window.

This reuses the existing workspace object rather than adding TokenDO: it has the
same per-server refresh serialization while retaining one registry writer. A
separate TokenDO becomes useful if workspace traffic makes this a bottleneck.

Callback state is deliberately not bound to the initiating browser. Initiation
requires owner admin authentication; completion independently requires an active
owner session in the same workspace. The random state is hashed, expires after ten
minutes and is consumed once, and PKCE binds the code to the stored verifier.
This lets an operator start through the CLI and finish in their signed-in browser
without treating possession of a callback URL alone as owner authorization.
