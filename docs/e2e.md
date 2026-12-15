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

Admin requests in this suite authenticate with a **test header**
(`x-test-admin: approved`), accepted only by the fixture Worker's injected admin
verifier. It is not an admin login and no production code reads it; the suite
therefore proves what the admin routes do, not how an owner signs in.

## What each group covers

Each test issues its own agent and profile, so any one can run alone
(`pnpm test:e2e -t "rotates a key"`). Setup applies every checked-in migration to
a fresh local D1, registers an HTTPS upstream through the admin route, seals its
synthetic bearer with the vault, then syncs and approves its tools. There is no
public secret-ingestion API. After every test, all responses (including streamed
chunks) and captured worker logs are checked for the upstream bearer; a log probe
proves that capture is active.

- **Tools:** the stored credential is encrypted. An SDK client lists and calls only
  the tools in its profile, a hidden tool answers `Tool not found`, and an agent
  without a profile sees nothing. A wildcard allow doesn't cover a tool until the
  owner marks it read-only.
- **Definition changes:** an upstream `list_changed` reaches the connected SDK
  client, the changed tool is quarantined, and approving the new fingerprint
  restores it.
- **Agent keys:** rotation stops the old key at once; revocation applies to the
  next request.
- **Rate limits:** a real local workerd binding allows two requests and rejects
  the third. Exhausted client and agent budgets answer 429 with `Retry-After`.
  A missing or throwing limiter answers 503. Fault injection is test-only, and the
  local counter says nothing about Cloudflare's distributed one.
- **Egress:** the upstream's name is rebound to a private address, and separately
  its stored URL is replaced with a private and a metadata IP. Both calls fail with
  `Downstream unavailable`, and the mock upstream's request counter doesn't move.
  A redirect to a private address is refused before a second dial.
- **Production entry:** still 503 with `no-store`.

Naming, fingerprints and policy are the real `@toolyard/core`. The egress adapter,
admin verifier and KEK are fixtures, so the suite proves the gateway's composition,
not production readiness or real TLS pinning. Production never imports fixtures.
`tests/production-entry.test.ts` runs the real `wrangler deploy --dry-run`, which
only bundles, checks the bindings it prints and then serves that exact bundle in
workerd to confirm that it refuses every request.

## Expected output

```text
Test Files  1 passed (1)
     Tests  16 passed (16)
```

CI runs this command in a dedicated `e2e` job. Ordinary `pnpm test` runs the
remaining unit/integration suite separately.

## Pinned-egress adapter contract

`pnpm exec vitest run tests/pinned-egress.test.ts` runs the socket contract harness.
It observes pinned IPv4/IPv6 connections, TLS server names, fallback, redirects,
POST bodies and Authorization, encoded CRLF in request targets, malformed
response headers, chunk decoding, the 1 MiB body cap and cancellation while
connecting, handshaking or reading. Cancellation must surface as an `AbortError`
or `TimeoutError`, and a malformed or oversized response must be rejected for that
reason rather than by the deadline. Negative adapters prove that an extra global
`fetch`, ignored or disguised cancellation, or an unenforced cap fails the harness. The
reference HTTP parser is a test double, never a deployment adapter. The harness
intercepts global `fetch` process-wide, so run its invocations sequentially.
Trailing-dot hosts are refused by the shared URL module at storage and egress.
