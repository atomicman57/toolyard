# v0.1.0 release checklist

This is the operator handoff. The source is a release candidate; no item below is
a claim that deployment, tag, release or npm publishing has occurred.

## Source and local evidence

- [ ] Review and merge the feature stack in the reported base order. Do not use a
      child PR's green CI as evidence that an unrelated merge result is tested.
- [ ] On the final merged commit: frozen install, `pnpm check`, `pnpm test:e2e`,
      `pnpm db:generate` with no migration diff, and `pnpm peers check`; all CI green.
- [ ] Preserve existing applied migrations. New lineage in this candidate follows
      main's 0005 with 0006–0011. Recheck main immediately before merging/deployment.
- [ ] Build OpenNext and run gateway, dashboard and both demo Wrangler dry-runs.
- [ ] Run `pnpm pack:cli`, inspect the archive, verify `toolyard --version` = 0.1.0
      and test install/use from a clean Node 24 directory. Do not publish by accident.
- [ ] Review dependency audit and conformance baseline findings; keep exact reasons
      for scoped gaps rather than claiming complete MCP certification.

## Restricted preview — the operator runs when authorized

- [ ] Create demo and owner projects with separate credentials, databases, DOs,
      queues, domains/routes and secret-manager entries. The demo pipeline must have
      no owner deployment token. Configure protected deployment environments separately.
      The prepared demo workflow is manual-only, main-only, and needs the explicit
      DEMO_DEPLOY_APPROVED variable and a reviewer-protected demo-preview environment.
- [ ] Replace placeholder IDs in private configs. Provision D1, OAuth KV,
      events queue + DLQ, REGISTRY/APPROVALS/CONNECTORS and all rate-limit bindings.
      Preserve DO migration tags and apply every D1 migration in order.
- [ ] Provision an opaque workspace. Set WORKSPACE_ID, PUBLIC_ORIGIN,
      OWNER_TOKEN_SHA256, VAULT_KEYS and VAULT_CURRENT_VERSION. Set the dashboard's
      GATEWAY service binding and GATEWAY_ADMIN_TOKEN secret. Back up KEKs privately.
- [ ] Keep GATEWAY_ENABLED and EGRESS_VERIFIED false while preparing resources.
      Set up a restricted preview for the [live-check harness](live-checks.md).
- [ ] Run every live-check scenario, including CL truncation, oversized headers,
      CL+TE, HTTP/1.0 read-to-close, TLS SNI/hostname mismatch, IPv6/address admission,
      forbidden ranges and redirect rejection. Commit actual runtime/date/results to
      ADR-0003. Never infer these from a dry-run or silently use unpinned fetch.
- [ ] Resolve/accept the Cloudflare TLS rollout gate and Cloudflare-fronted upstream
      restriction explicitly. If the runtime rejects expectedServerHostname, keep the
      gateway disabled and revisit ADR-0003. This is an availability/release blocker.
- [ ] Verify OpenNext's experimental Node middleware on the preview: nonce CSP,
      no-store, cookies, same-origin server actions, passkey RP/UV/counter behavior,
      logout/session expiry and no browser-visible server credential. Check the exact
      route/forwarded-host configuration; route connector upgrades to the gateway.
- [ ] Set EGRESS_VERIFIED=true only after the live gate passes; set GATEWAY_ENABLED=true
      only when ready to receive traffic. Confirm missing bindings/secrets still fail closed.

## Functional and operational signoff

- [ ] Run a synthetic owner-console → register → definition approve → profile/agent
      → generated config → SDK call → pending → owner decide → execute once → audit/trace
      journey against the preview. Verify replay, denial, expiry, policy change and revoke.
- [ ] Exercise agent OAuth discovery/S256/audience/rotation/revocation and a mock
      downstream OAuth issuer on the preview. Never use a paid LLM for this check.
- [ ] Verify connector disconnect/reconnect/device revoke with a synthetic stdio
      program. Validate output caps, error redaction and default-denied tools.
- [ ] Verify OTLP JSON ingestion and HookRelay signatures/deduplication using test
      receivers; monitor retries/DLQ, independent audit checkpoints and backup recovery.
- [ ] Choose operational budgets, audit storage alerts and retention policy.
      Verify native keychain and explicit file fallback on intended CLI operating systems.
- [ ] For demo exposure: set a new DEMO_VAULT_KEY, canonical PUBLIC_ORIGIN, fixed fake
      service binding and DEMO_ENABLED=true only in the demo project; test visitor
      separation, one-hour alarm cleanup, next-day reset, CSRF and budget limits.
- [ ] Record a 90-second deployed synthetic demo, inspect every frame and remove
      keys/cookies/desktop/personal data before publishing. The anonymous demo has a
      minimal inbox; the full passkey console is a separate private composition.
- [ ] Measure deployed p50/p95 versus direct synthetic upstream, including sample
      count, warmup, runtime, region and configuration. Commit a report. The existing
      local Miniflare benchmark is explicitly not a deployed-performance claim.

## Tag and publication — final human actions

- [ ] Confirm the tested merged SHA, preview gates and changelog; convert the
      unreleased 0.1.0 heading to the actual release date only at signoff.
- [ ] The maintainer creates the annotated `v0.1.0` tag and release when ready. Neither is
      created by this preparation work. Publishing the CLI archive is a separate explicit
      action; verify package ownership/access before any npm publish.
- [ ] Attach checksums, reviewed proof and supported configuration/known limitations.
      Keep private owner deployments and secrets out of public release assets.
