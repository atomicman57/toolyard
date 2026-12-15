# ADR-0005: OAuth for agents, and how the owner signs in

Status: accepted. Implemented in `apps/gateway/src/agent-oauth.ts` and
`apps/gateway/src/owner.ts`.

## Context

Hosted MCP clients can't be handed an API key: they expect OAuth 2.1 as the MCP
authorization spec (2026-07-28) describes it. Someone has to approve each client, so
OAuth also needs an answer to "who is the owner?", which the admin API had left to an
injected verifier.

## Decision

**The gateway is its own authorization server**, using
`@cloudflare/workers-oauth-provider` for the protocol: metadata, PKCE, codes, token
issuing and rotation, revocation and registration. We write what the library leaves to
the application: consent, what a grant means, and what a token is worth here.

**A grant connects a client to one agent.** At consent the owner picks an existing
agent, and the client gets that agent's profiles, rate limit and approvals. There is
one scope, `mcp:tools`. Finer scopes would be a second policy to keep in step with
profiles, and the client, not the owner, chooses which scopes to ask for.

**D1 decides whether an agent is active, on every request.** Grants live in Workers KV,
which can serve a deleted record for up to a minute elsewhere. Revoking an agent in D1
takes effect on the next request whatever KV says; its KV grants are then cleaned up.
Revoking a single grant, or a token at the client's request, can lag by that minute.

| Rule            | Value                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Audience        | `https://<gateway>/mcp` only, checked by the library and again by the gateway                                                     |
| PKCE            | S256 for every client. The library allows confidential clients to omit it, so the gateway refuses                                 |
| Access token    | 15 minutes                                                                                                                        |
| Refresh token   | 7 days from consent, rotated on use. The previous one works until its successor is first used, so a lost response isn't a lockout |
| Client identity | Metadata document first, then dynamic registration, which MCP deprecates but many clients still need                              |
| Stored in KV    | Hashes of tokens and codes; grant contents encrypted under the token                                                              |

**The owner holds one random token**, `tyo_` plus 256 bits. The Worker is configured
with its SHA-256. A fast hash is safe only because the token is random, so anything
not in that format is refused before hashing. Passkeys fit the dashboard better and
can replace this without changing anything else here.

**Browser pages use a session cookie; the admin API doesn't.** `/authorize` needs a
person looking at a page, so signing in sets a 30-minute `__Host-` cookie whose hash
is in D1. `/admin` and `/mcp` ignore it, which leaves no cookie for a hostile page to
ride into the admin API. Replacing the owner token ends every session.

**Sign in comes before everything else on `/authorize`.** An anonymous visitor can't
make the gateway fetch a client's metadata document, write consent records or read
agent names.

## Consequences

- Client metadata documents are fetched with the Worker's own `fetch`, not the pinned
  adapter of [ADR-0003](0003-pinned-egress-adapter.md). `global_fetch_strictly_public`
  is therefore required, and the library refuses these clients without it. The request
  carries no credentials and only a signed-in owner can trigger it at `/authorize`; a
  token request can only refetch the document of the client it names.
- Registration is open, as clients need it to be. It spends the strict per-address
  budget, and unused registrations expire after 7 days.
- Rotating an agent's API key doesn't disconnect its OAuth clients. Revoking the agent
  disconnects everything.
- Losing the owner token means setting a new hash. Nothing can recover the old one.

**Refresh-token reuse revokes the grant.** `workers-oauth-provider` rejects a
superseded refresh token but leaves its grant alive, and has no option to change that.
The gateway wraps the token endpoint instead of reading the library's private records:
it stores the hash of each refresh token it issues, with that grant's ID, for the
token's lifetime. When the library answers `invalid_grant` to a token with such a
record, the token was replayed, or was displaced by a replay, so the gateway calls the
library's public `revokeGrant`. A token it never issued revokes nothing, so knowing a
grant ID isn't enough to disconnect a client.

This keeps the library's grace window for lost responses. Two parallel refreshes by one
client can look like a fork and force a new consent. KV is eventually consistent across
locations, so detection can lag by about a minute; the refresh lifetime was cut from 30
to seven days to bound that exposure. A Durable Object per grant would make it strict,
at the price of a second store for grants the library already owns.
