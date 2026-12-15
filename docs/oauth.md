# Connecting an agent with OAuth

For clients that take a URL and open a browser, instead of an API key. Design and
trade-offs: [ADR-0005](adr/0005-agent-oauth-and-owner-sign-in.md).

1. Create the agent and give it profiles
   ([how](profiles-and-agents.md)).
2. Give the client the gateway's `/mcp` URL.
3. The client opens the gateway's consent page. Sign in with the owner token, check
   who is asking and where access will be sent, and pick the agent.

The client then has exactly that agent's tools. Access tokens last 15 minutes and
refresh by themselves for seven days, after which the client asks again.

## Before you press Allow

- **Who is asking.** A domain is verified: the app's identity document came from it. "An
  app that registered itself" chose its own name, so the name proves nothing.
- **Where access is sent.** For an app on your computer, continue only if you started
  connecting from it a moment ago.

## Seeing and ending access

| Operation                     | Route                                      |
| ----------------------------- | ------------------------------------------ |
| List an agent's OAuth clients | GET `/admin/agents/:id/grants`             |
| Disconnect one                | DELETE `/admin/agents/:id/grants/:grantId` |
| Disconnect the agent entirely | POST `/admin/agents/:id/revoke`            |

Revoking the agent takes effect on the next request. Disconnecting one client can take
up to a minute to reach every Cloudflare location. Either way, a change stream that is
already open can stay open for up to a minute; it carries no tool data.

## Endpoints

| Path                                                 | Purpose                         |
| ---------------------------------------------------- | ------------------------------- |
| `/.well-known/oauth-protected-resource`, and `…/mcp` | Resource metadata (RFC 9728)    |
| `/.well-known/oauth-authorization-server`            | Server metadata (RFC 8414)      |
| `/authorize`, `/sign-in`                             | The owner's pages               |
| `/oauth/token`                                       | Codes, refresh and revocation   |
| `/oauth/register`                                    | Dynamic registration (RFC 7591) |

OAuth is composed explicitly (`createGateway({ oauth: agentOAuth({ ... }) })`) and
needs an `OAUTH_KV` namespace and the `global_fetch_strictly_public` flag. Without it
the gateway accepts API keys only, and none of these routes exist.
