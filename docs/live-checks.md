# Live egress checks

These checks confirm on Cloudflare's deployed runtime what
[ADR-0003](adr/0003-pinned-egress-adapter.md) assumes about `connect()` and
`startTls()`. They close the open criteria in
[#20](https://github.com/atomicman57/toolyard/issues/20). **Run them before enabling
the gateway.** CI only runs the same checks locally, in `tests/live-checks.test.ts`.

You deploy a temporary Worker and run a small test server. The Worker contacts only
that server, Cloudflare's DNS resolver and `1.1.1.1`. It has no database, vault or
gateway bindings.

## What you need

- A machine with a public IPv4 address (IPv6 too, if you can) and port 443 free. It
  must **not** be behind Cloudflare's proxy, because `connect()` can't reach
  Cloudflare addresses. Use a DNS-only record.
- A hostname pointing at it, called `ORIGIN` below, with a publicly trusted
  certificate, for example from Let's Encrypt.
- Node 24, this repository on both machines, and `wrangler login` done on yours.

## 1. Start the test origin

On the public machine:

```sh
sudo node scripts/live-checks/origin.mjs \
  --cert /etc/letsencrypt/live/ORIGIN/fullchain.pem \
  --key /etc/letsencrypt/live/ORIGIN/privkey.pem
```

Binding port 443 needs root or `CAP_NET_BIND_SERVICE`. From your own machine,
`curl https://ORIGIN/ok` must print `ok`.

## 2. Deploy the temporary Worker

```sh
export LIVE_CHECK_TOKEN="$(openssl rand -hex 32)"
pnpm exec wrangler deploy --config scripts/live-checks/wrangler.jsonc \
  --var ORIGIN_HOST:ORIGIN
printf %s "$LIVE_CHECK_TOKEN" | pnpm exec wrangler secret put LIVE_CHECK_TOKEN \
  --config scripts/live-checks/wrangler.jsonc
```

The Worker answers 503 until both values are set, and 401 without the token.

## 3. Run the checks

```sh
node scripts/live-checks/run.mjs --url https://toolyard-live-checks.SUBDOMAIN.workers.dev
```

The output is a Markdown table. The command exits 0 only if nothing failed or was
skipped. If your origin has no IPv6 address, add `--allow-skips` and say so in the
ADR.

| Check                                                          | If it fails                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| DNS over HTTPS                                                 | The Worker can't reach the resolver, so every downstream call would fail                     |
| IPv4 literal on port 443                                       | Stop. `connect()` or `startTls()` doesn't work as designed; see the ADR's main risk          |
| IPv6 literal on port 443                                       | IPv6-only servers are unreachable; IPv4 still works                                          |
| SNI                                                            | Stop. Servers that share an address would present the wrong certificate                      |
| Certificate for another name                                   | **Stop. Never enable the gateway.** TLS isn't authenticating the server                      |
| Truncation, oversized headers, both framings, HTTP/1.0, stream | The runtime delivers bytes differently from local workerd; reproduce it in the harness first |
| Cloudflare address (informational)                             | Records whether servers behind Cloudflare are reachable                                      |

If the first IPv4 check reports that `expectedServerHostname` is not supported, the
rollout described in the ADR has reached production.

## 4. Clean up and record

```sh
pnpm exec wrangler delete --config scripts/live-checks/wrangler.jsonc
unset LIVE_CHECK_TOKEN
```

Stop the origin. Add the table and its date to ADR-0003 and tick the items in #20.
The table contains the origin's address in one or two details; remove it if you don't
want it public.
