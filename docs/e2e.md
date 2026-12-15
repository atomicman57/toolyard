# Local gateway end-to-end suite

Use the Node version in `.node-version` and the pinned pnpm version in
`package.json`. After `pnpm install --frozen-lockfile`, run:

```sh
pnpm test:e2e
```

No account, credentials, deployment, remote D1, third-party upstream or LLM is
needed. Miniflare starts local workerd isolates with ephemeral SQLite-backed D1
and Durable Objects. The suite bundles the gateway and registry with esbuild and
uses a mock Streamable HTTP MCP upstream in a separate worker/DO. The official
MCP TypeScript SDK client sends real MCP requests through the gateway Fetch
boundary and reads streaming notifications without buffering SSE. All upstream
traffic goes through a local service binding; no public DNS lookup or network
dial occurs. Disposal closes SDK clients, subscriptions, workers and local storage.

## Walkthrough

1. Apply every checked-in migration to fresh local D1; provision synthetic
   workspaces. Register an HTTPS upstream through the admin HTTP route and seal
   its synthetic bearer into the vault. There is no public secret-ingestion API;
   local provisioning uses the scoped repository and encryption API.
2. Sync and approve its tools. Create an agent key and an echo-only profile via
   admin routes, then assign the profile. The official client initializes,
   lists only the permitted tool, calls it and receives the echoed result.
   A hidden tool call is rejected. Responses (including streamed chunks) and
   captured worker logs are checked for bearer leakage; a probe verifies that
   log capture is active. The stored envelope is checked for encryption.
3. Subscribe using the SDK. Wait until the upstream watch is connected, mutate
   the upstream tool and emit `list_changed`. Poll D1 for the new observation,
   require a notification at the connected SDK client, and verify quarantine
   removes the tool until the new fingerprint is approved.
4. Rotate the agent key, reject the old key and initialize another SDK client
   with the replacement. Revoke it and reject both keys. Verify 429 and
   `Retry-After` with a real local workerd rate-limit binding (two requests
   allowed, third rejected), and exhausted client/agent budgets, plus 503 when each required
   limiter binding is missing or throws. Limiter fault injection is test-only;
   the native local counter is also exercised, without claiming to test
   Cloudflare's distributed counter implementation.
5. Verify the production entry remains 503 with `no-store`. Exercise private-IP
   URL admission, private DNS resolution and a redirect to a private address
   through the real egress guard, requiring no second dial.

The naming/fingerprint and exact-match policy fixtures are explicitly test-only.
The owner's canonical core and socket adapter are still tracked separately;
this suite verifies the gateway composition and persisted profile plumbing, not
production readiness or real TLS pinning. Production never imports these fixtures.
`tests/production-entry.test.ts` also pins Wrangler's `main` to `src/index.ts`.
CI validates that entry with `wrangler deploy --dry-run`, which only bundles it.

## Expected output

Timings vary; successful runs include these milestones followed by two passing
Vitest tests:

```text
PASS workspace + encrypted secret + profile + SDK initialize/list/call
PASS upstream list_changed -> registry sync -> SDK notification + quarantine/approval
PASS key rotation/revocation + 429 + unavailable limiters 503 + production 503
PASS private IP/resolution + redirect-to-private denied
Test Files  1 passed (1)
     Tests  2 passed (2)
```

CI runs this command in a dedicated `e2e` job. Ordinary `pnpm test` runs the
remaining unit/integration suite separately.

## Pinned-egress adapter contract

`pnpm exec vitest run tests/pinned-egress.test.ts` runs the socket contract harness.
It observes pinned IPv4/IPv6 connections, TLS server names, fallback, redirects,
POST bodies and Authorization, encoded CRLF in request targets, malformed
response headers, chunk decoding, the 1 MiB body cap and cancellation while
connecting, handshaking or reading. Negative adapters prove that an extra global
`fetch`, ignored cancellation or an unenforced cap fails the harness. The
reference HTTP parser is a test double, never a deployment adapter. The harness
intercepts global `fetch` process-wide, so run its invocations sequentially.
Trailing-dot hosts are refused by the shared URL module at storage and egress.
