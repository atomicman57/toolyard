# Owner console

The Next.js App Router console runs on Workers through OpenNext. It has no database
binding. Every read and change crosses the gateway's service binding, with current
owner-session verification before the server adds its owner bearer credential.
Client components contain neither that credential nor downstream vault tokens.
Agent issue/rotate deliberately shows the new agent key once in the action result;
save it privately and navigate away. The key never enters a URL or browser storage.

The console covers HTTP server registration/sync/enable, OAuth connection, pinned
catalog review, owner risk, profile rules, agent/profile assignment and key lifecycle,
exact-argument approval decisions, audit export and health. Register local devices
through the owner API/CLI; their tools then appear in the same catalog and policy UI.
Definitions are React-escaped and bidi/zero-width/control characters are rendered
as explicit Unicode escapes before review. Approval arguments are shown in full;
new approval decisions default to deny.

Build locally:

```sh
pnpm --filter @toolyard/dashboard build
pnpm --filter @toolyard/dashboard build:worker
```

These commands do not deploy. The private dashboard configuration needs a GATEWAY
service binding, PUBLIC_ORIGIN and a GATEWAY_ADMIN_TOKEN Worker secret containing
the owner bearer. The public origin must match the gateway and WebAuthn RP. Route
`/connectors/*` directly to the gateway, since the Next proxy does not upgrade
WebSockets. The admin API can remain on a private gateway route for the CLI; it
always requires its own owner bearer. Public MCP/OAuth/owner protocol routes can be
proxied by the console. `/admin` is never forwarded by its public catch-all route.

Bootstrap with the recovery-token form, enroll a passkey, and subsequently use
passkey sign-in. Cookies are Secure/HttpOnly; logout removes the D1 session. Next
server actions enforce same-origin requests and recheck the owner session. Pages
and responses are no-store. The nonce CSP refuses framing, foreign base URLs and
foreign form actions. Browser permission or verification failure grants no session.

The local browser suite runs the exact OpenNext Wrangler dry-run bundle in
workerd with an explicit gateway service binding, built assets and synthetic
credentials. A test-only edge wrapper serves assets and restores browser Origin
and canonical forwarded-host headers after Miniflare's external-fetch checks.
The browser connects directly over loopback HTTPS with a temporary certificate;
no certificate is trusted system-wide and external DNS is disabled. Production
imports none of that wrapper and has no HTTP fallback for a missing service binding.
JSON audit exports preserve chain bytes for CLI verification. CSV exports quote
fields and neutralize spreadsheet formula prefixes; they are for viewing, not chain
verification. Exports above 10,000 events require paging the owner API directly.

OpenNext currently marks Node.js middleware/proxy support experimental. The local
build and dry-run checks validate packaging; preview verification of session and
CSP behavior remains mandatory before enabling a route. Keep this limitation in
the release checklist rather than treating a build as deployed-runtime evidence.

The committed [local accessibility result](verification/dashboard-accessibility.json)
records a Lighthouse 13.8.0 score of 100 on the authenticated audit console. It is
local evidence, not a deployed-site measurement. The browser suite enforces a
minimum of 90 and tests poisoned-definition rendering and re-quarantine.
