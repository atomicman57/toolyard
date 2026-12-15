# Threat model: v0.1.0

Assets: downstream credentials/refresh tokens, owner and agent authority, exact
approval intent, tool definitions, audit integrity, local process access and cloud
budgets. The owner, deployed Worker code/bindings, KEK secret manager, trusted edge
headers and allowlisted local programs are trusted. Agents, tool descriptions,
results, OAuth metadata, network replies and anonymous demo visitors are untrusted.

## Boundaries and evidence

| Threat                                          | Control and local evidence                                                                                                                                                                                    | Residual risk / operator responsibility                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Agent asks for hidden tool or another workspace | Scoped repositories, composite keys, deny-default deterministic policy; concurrent cross-workspace/key/profile SDK tests                                                                                      | Trusted composition must never issue scopes from arbitrary request fields                                                     |
| Tool-definition rug pull                        | Canonical fingerprint, exact-version owner CAS, quarantine; live checks before dispatch and after approval hold; SDK drift regressions                                                                        | No network protocol can make a malicious provider execute the advertised semantics; tiny post-check race remains              |
| Injected email asks to transfer                 | Separate read profile and approve policy; synthetic email → denied fake-bank transfer e2e; annotations cannot override owner risk                                                                             | No prompt-injection detection, recipient/amount policy, or guarantee a human reads carefully                                  |
| Approval swap/replay/concurrent retry           | Exact canonical args + agent/server/tool/fingerprint/operation; atomic claims, expiry, pending caps, re-authorization before the claim; lifecycle/replay e2e                                                  | At-most-once dispatch; ambiguity after crash/timeout requires human reconciliation                                            |
| Secret theft or token passthrough               | AES-GCM/AAD envelopes; separate agent/downstream grants; fixed errors, parsed literal-secret rejection; vault/OAuth/disclosure regressions                                                                    | Runtime/owner compromise and malicious provider encodings are outside the guard; scope each upstream grant                    |
| OAuth interception/mix-up/replay                | S256, audience, issuer binding, single-use state/code/verifier, short access/rotated refresh, refresh reuse revokes the grant, sealed downstream tokens; local mock-AS SDK e2e and 20-way refresh concurrency | Upstream issuer/admin trust and provider revocation latency; individual KV revoke can lag one minute                          |
| Owner takeover / CSRF                           | UV-required passkeys, RP/origin, single-use challenge, hashed sessions, origin checks; virtual-authenticator browser tests                                                                                    | Recovery bearer is equivalent owner authority; OpenNext experimental middleware requires deployed CSP/session verification    |
| XSS or misleading Unicode                       | React escaping, restrictive nonce CSP, visible control characters, poisoned-definition browser test; script-free anonymous inbox                                                                              | External clients render their own content; approvals still require human judgment                                             |
| SSRF / DNS rebinding / redirects                | Shared HTTPS admission, all resolved addresses checked each request, address-pinned TLS, no 3xx; parser/testkit/local socket tests                                                                            | Cloudflare TLS rollout and Cloudflare-address limitations require live release gate; no unpinned fallback                     |
| Malformed/huge transport replies                | Bounded parser, headers/framing rules, byte caps, timeouts, SDK output-schema validation, circuit breaker; CL truncation/CL+TE/header/HTTP1.0 tests                                                           | Runtime behavior must match local workerd; streaming/downstream ambiguity remains                                             |
| Concurrency / budget abuse                      | Per-IP/auth/agent/tool bindings, eight server leases (four per agent) with bounded wait/expiry, stream caps; limiter/lease tests                                                                              | Edge limits are approximate; monitor costs/storage and DLQ, keep audit checkpoints                                            |
| Connector impersonation / local shell access    | Revocable hashed device keys, server ownership every message, generation fencing, correlation/size limits; real local stdio SDK journey                                                                       | Local configuration/programs/account are trusted; no auto-install or arbitrary remote shell                                   |
| Audit edit, export loss, webhook replay         | Chain hashes, synchronous start, queue/outbox retries and idempotency; tamper/duplicate/export tests, shared HookRelay signing vector                                                                         | Independent checkpoints needed; exports may duplicate and reveal tool names/IDs; receiver verifies timestamp and deduplicates |
| Demo escape / visitor crossover                 | Separate composition/project; fixed service-binding paths, no real credentials/network; scoped one-hour rooms, request/create budgets and global room cap; isolation/expiry SDK tests                         | Public abuse is not solved by approximate limits; fake in-flight calls can finish at expiry; no personal inputs               |

## Data flow and retention

Agent bearer → hash/grant verification → scoped policy → pinned tool definition →
optional approval → credential injection into one downstream → bounded result. The
agent's bearer and arbitrary `_meta` never reach downstream. Only a validated child
traceparent is propagated. Pending arguments are visible to the authenticated owner and
encrypted in ApprovalDO. Audit and exported spans use argument hashes keyed per
workspace.

D1 stores vault ciphertext, key/session hashes, definitions, scoped metadata and
append-only audit. Production audit has no automatic retention deletion in v0.1; select
operational budgets and backup policy. Approval records and their events are deleted
seven days after they expire, and revoked agents with their key trail after 30 days; an
approval deleted that way can never be replayed, only requested again. Demo expiry
deliberately destroys its isolated workspace/DO state, and drops late queue events for
that removed workspace.

## Release decisions still requiring deployed evidence

Read [ADR-0003](adr/0003-pinned-egress-adapter.md) and run
[live checks](live-checks.md) on an authorized restricted preview. Record hostname
verification, forbidden addresses and framing behavior on the actual runtime. Test
console cookies, nonce CSP, actions, service bindings and connector upgrades. Keep
both production gates false until the operator accepts those results. See the
[release checklist](release-checklist.md); local dry-run output is not deployment proof.
