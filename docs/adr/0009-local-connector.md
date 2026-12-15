# ADR-0009: Outbound stdio connector

Status: accepted; official SDK → gateway → local WebSocket → stdio tested locally.

One ConnectorHub per workspace/device accepts one hibernatable outbound WebSocket.
Device tokens are random 256-bit `tyd_` values shown once and stored as hashes in
D1. A token is a separate capability from agent and owner credentials. Revocation
updates D1 and disconnects the socket; every connection and RPC rechecks the device.
A browser Origin is refused. Tokens travel only in Authorization headers, never
URLs. Replacing a connection changes a durable generation so late events from the
old socket cannot disrupt its successor.

The local allow-list maps registered server IDs to explicit command/argument/env
arrays. The cloud sends only correlated MCP JSON-RPC, never a command. There is no
shell, inbound listener or inherited credential environment; local stderr is
ignored. Each SDK transport gets an independent stdio session to avoid colliding
request IDs or protocol state. Closing a transport closes its subprocess. Limits:
16 configured servers, 32 sessions, 64 pending RPCs per device, 15-second RPC wait,
70 KiB request frames and 1 MiB response frames. A five-minute local session ceiling
contains abandoned processes. Registry watches renew every 55 seconds.

Both HTTP and connector transports use the same official SDK catalog limits and
output validation. Registry pinning, profiles, approvals, audit and server leases
apply to connector tools identically. Downstream definition-change notices ask the
registry to resync; agents see only approved changes. Disconnected calls fail, not
retry: reconnect never replays a possibly executed side effect. Backoff is bounded
with jitter, and authentication denial stops the loop. Cancellation stops children.

The connector host can execute the configured commands and see their tool results;
it is explicitly trusted by the owner. Never run it with an unreviewed config.
Config files containing environment secrets must be permission restricted and
untracked. Production binds the hub independently of public HTTP egress: there is
no synthetic resolver or public-fetch substitute in the connector path.
