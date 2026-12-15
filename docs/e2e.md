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
a fresh local D1, then registers an HTTPS upstream, stores its synthetic bearer,
syncs it and approves its tools, all through the admin API. After every test, all responses (including streamed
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
- **OAuth sign-in:** an SDK client discovers the gateway, registers, waits for the
  owner's consent and calls a tool, until its agent is revoked. The browser is a
  small cookie jar that reads the real pages.
- **Rate limits:** a real local workerd binding allows two requests and rejects
  the third. Exhausted client and agent budgets answer 429 with `Retry-After`.
  A missing or throwing limiter answers 503. Fault injection is test-only, and the
  local counter says nothing about Cloudflare's distributed one.
- **Egress:** the upstream's name is rebound to a private address, and separately
  its stored URL is replaced with a private and a metadata IP. Both calls fail with
  `Downstream unavailable`, and the mock upstream's request counter doesn't move.
  A redirect to a private address is refused before a second dial.
- **Containment:** the gateway's own `fetch` is answered by the suite, which fails if
  anything asked for an address it doesn't serve.
- **Owner console:** the packaged OpenNext Worker runs beside the gateway with a
  local service binding and built assets. A Playwright virtual passkey enrolls the
  owner, who registers a server, reviews its tool, creates profiles/agents, generates
  configuration and decides an SDK-requested approval. The SDK retry executes and
  the owner sees the privacy-safe audit. Lighthouse checks local console accessibility.
- **Production entry:** disabled by default; the exact Wrangler dry-run bundle is
  exercised with each required binding/config item omitted, and with complete local
  bindings for an SDK list. All refusal responses are 503 with `no-store`.

Naming, fingerprints and policy are the real `@toolyard/core`. The egress adapter,
admin verifier and KEK are fixtures, so the suite proves the gateway's composition,
not production readiness or real TLS pinning. Production never imports fixtures.
`tests/production-entry.test.ts` runs the real `wrangler deploy --dry-run`, which
only bundles, checks the bindings it prints and then serves that exact bundle in
workerd to confirm that it refuses every request.

## Expected output

```text
Test Files  1 passed (1)
     Tests  N passed (N)
```

CI runs this command in a dedicated `e2e` job. Ordinary `pnpm test` runs the
remaining unit/integration suite separately.

## Pinned-egress adapter contract

`pnpm exec vitest run tests/pinned-egress.test.ts` runs the socket contract harness
against the production adapter, `createPinnedEgress`. It observes pinned IPv4/IPv6
connections, TLS server names, fallback, redirects, POST bodies and Authorization,
encoded CRLF in request targets, and these responses:

- accepted: chunked bodies, bodies at the 1 MiB cap, HTTP/1.0 bodies that end at
  close, and a response delivered one byte at a time;
- refused: malformed or oversized headers, a body shorter than `Content-Length`, a
  chunked body without its final chunk, both `Content-Length` and
  `Transfer-Encoding`, conflicting lengths, and bodies above 1 MiB.

Cancellation while connecting, handshaking or reading must surface as an `AbortError`
or `TimeoutError`, and a bad response must be refused for that reason rather than by
the deadline. A deliberately breakable test adapter proves that the harness notices
each broken rule. The harness intercepts global `fetch` process-wide, so run its
invocations sequentially. Trailing-dot hosts are refused by the shared URL module at
storage and egress.

`tests/live-checks.test.ts` goes one step further and runs the adapter over real
workerd sockets against a local TLS server, with a certificate generated by
`openssl` for that run. The same checks run against a deployment from
[the live-check runbook](live-checks.md).
