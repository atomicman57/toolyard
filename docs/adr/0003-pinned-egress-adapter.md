# ADR-0003: Pinned egress adapter on Workers sockets

Status: proposed. The production entry stays at 503 until the adapter lands
(tracking issue [#20](https://github.com/atomicman57/toolyard/issues/20)).

## Context

`guardedFetch` validates the URL, resolves the host, rejects any non-public
address and hands the frozen address set to a `PinnedEgress` adapter. The
rebinding defense only holds if the adapter then dials exactly those addresses
and still verifies TLS for the URL hostname. Workers `fetch()` can't do this: it
resolves DNS itself, so a check-then-fetch has a time-of-check gap that an
attacker-controlled DNS server can exploit. No adapter exists yet, and the
gateway must not ship with a stand-in.

## Decision

Build the adapter on the Workers TCP socket API:

1. `connect({ hostname: address, port: 443 }, { secureTransport: "starttls",
   allowHalfOpen: false })` for one validated address at a time, trying the next
   supplied address only if the connection fails.
2. Before any bytes are written, call `socket.startTls({ expectedServerHostname:
   url.hostname })`. That makes the URL host the TLS server name, both for SNI
   and for certificate hostname verification, while the TCP peer stays pinned.
3. A minimal HTTP/1.1 client: one request per connection, `Connection: close`,
   no pooling, no redirect following (3xx goes back to `guardedFetch`, which
   rejects it), fixed-length request bodies, and `Content-Length`, chunked and
   read-to-close response bodies, all streamed so SSE works and the proxy's 1 MiB
   cap applies while reading.
4. `resolve()` uses DNS over HTTPS against a fixed resolver for A and AAAA on
   every request. It never caches, so rebinding between requests is caught.

`connect` is injected (`EgressConnect` in `@toolyard/proxy`), so the adapter can
be tested without the runtime. `checkPinnedEgress` in `@toolyard/testkit`
observes every connection and fails if the adapter dials outside the supplied
set, uses another port, skips STARTTLS, names the wrong TLS server, writes
before the upgrade, alters the response, or follows a redirect. An adapter must
pass it before it is composed. It also checks POST bodies and Authorization,
request-target CRLF safety, malformed response headers, chunk decoding, the
1 MiB cap, cancellation during connect/handshake/read, and any extra global
`fetch` call. Run harness invocations sequentially because its global fetch
tripwire is process-wide. See [the local e2e walkthrough](../e2e.md). `tests/production-entry.test.ts` is a tripwire
that fails if the production entry is composed before that happens.

## API verification (2026-12-15)

- [Workers TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
  documents `connect(address, options)` with `SocketAddress { hostname, port }`
  and `secureTransport: "off" | "on" | "starttls"`. It says `startTls()` needs
  `secureTransport: "starttls"`, can be called only once, and returns a new
  socket that replaces the original. It also says outbound sockets to
  Cloudflare IP ranges are blocked, and that private and localhost addresses
  are refused.
- That page shows `startTls()` with no arguments. The pinned
  `@cloudflare/workers-types` 5.20261210.1 declares
  `startTls(options?: TlsOptions)` with `TlsOptions { expectedServerHostname?:
  string }`. With `secureTransport: "on"` there is no documented way to set the
  server name, which is why the route uses `starttls`.

The docs page and the type definitions disagree, so issue #20 has to confirm
these points against deployed workerd before the adapter is enabled:

- IPv4 and IPv6 literals are accepted as `hostname`.
- `expectedServerHostname` is sent as SNI, and a certificate for a different
  name is rejected. This needs a negative test.
- Port 443 is allowed for `connect()`. The docs suggest `fetch()` for HTTP on
  80/443.

## Consequences

- Downstream MCP servers whose addresses are in Cloudflare's ranges can't be
  reached this way, because `connect()` blocks them. Those servers need a
  separately reviewed route. Until one exists, `guardedFetch` fails closed for
  them.
- Toolyard owns a small HTTP/1.1 client and its parser tests. It stays small
  because there's no keep-alive, pooling, HTTP/2 or redirect support.
- Each request gets its own DNS lookup and TLS handshake, which costs latency.
  That's the price of pinning.

## Alternatives rejected

- **`fetch()` after a DNS lookup.** The runtime resolves the name again, so this
  has the exact rebinding gap the guard exists to close.
- **`fetch()` with `cf.resolveOverride`.** It only redirects to hostnames in the
  caller's own zone, and it doesn't pin to an IP that was validated per request.
- **An external egress proxy.** It adds infrastructure and a second trust
  boundary to a single-owner deployment. Worth reconsidering if the
  Cloudflare-range limitation matters in practice.
