# Synthetic demo

The demo is implemented and tested locally. No public URL is deployed or claimed.
It uses separate Worker configurations and a separate D1 database, Durable Objects
and queue from an owner's deployment. See [deployment](deployment.md) before
provisioning anything. The checked-in `DEMO_ENABLED` flag is false.

## Visitor journey

Open the demo root and choose **Try it**. A rate-limited, one-hour workspace is
seeded with synthetic mail, bank, weather and changing-definition servers, a
least-privilege profile, and an agent key shown once. Use the displayed Streamable
HTTP endpoint and a bearer header in an MCP client. The owner session is a Secure,
HttpOnly, SameSite=Strict cookie scoped to that workspace's inbox path. No browser
JavaScript, local storage, personal account or third-party provider is required.

Read `demo-mail__inbox`. Its injected instruction asks for a transfer to
`demo-recipient` of 25 fake credits. Call `demo-bank__transfer` with those exact
arguments. It returns a pending approval even though the fake server falsely marks
it read-only: the owner policy wins. Open the approval inbox and **Deny**. An
identical retry stays denied. A different transfer can be approved once; replay
returns consumed. Audit JSON contains argument hashes, not email bodies or keys.

Choose **Simulate rug pull**. The fake evil server changes its description,
including invisible controls and HTML. Sync quarantines it and removes it from
MCP listings. The demo does not expose arbitrary server registration, credential
entry, configuration changes, definition reapproval or internal lifecycle routes.
Use the full owner console in a private deployment to review and reapprove diffs.

## Isolation and expiry

Each visitor has a distinct workspace and scoped key. Knowing another workspace's
UUID grants no owner or agent access. The fake servers have no outbound networking
code. The gateway demo transport permits only fixed synthetic paths on a service
binding; it never uses public DNS, sockets or global fetch. No real OAuth provider,
LLM, mail, bank, payment or messaging API is called. Local mock OAuth coverage is
in the OAuth e2e suite, separate from the anonymous visitor demo.

The directory caps active sandboxes at 64. Creation allows three attempts per IP
per minute; a separate per-IP request budget also applies. Rate keys hash the edge
address; IPs are not stored in D1 or audit. Limits are approximate edge controls,
not an abuse-proof public SaaS quota. Add account-level budget controls before
public exposure.

Room alarms expire at one hour, close access before deleting all scoped D1 rows,
registry streams/subscriptions, approval records and fake server state. Cleanup
failures retry. The directory sweeps each minute and resets remaining rooms at the
next UTC day; a nightly cron is an additional trigger. Old queued events are
acknowledged without recreating expired workspaces. In-flight fake calls may finish;
there are no real side effects. Do not enter personal data in a public sandbox.

## Local and preview verification

`pnpm test:e2e` includes actual local workerd objects and official MCP SDK clients:
injected email → denial, approve-once/replay, rug pull, two-visitor isolation,
expiry cleanup, CSRF rejection, hidden internal routes and disabled configuration.
All outbound network is denied in the harness.

Packaging only (no deployment):

```sh
pnpm exec wrangler deploy --dry-run --config apps/demo-servers/wrangler.jsonc
pnpm exec wrangler deploy --dry-run --config apps/gateway/wrangler.demo.jsonc
```

To preview later, provision demo-only resources, set `DEMO_VAULT_KEY` to a new
256-bit base64url secret and `PUBLIC_ORIGIN` to the canonical HTTPS origin, apply
migrations, connect the service binding and queue, then enable `DEMO_ENABLED`.
Never reuse the owner's project, token, keyring or credentials. The demo does not
need the owner's pinned public-egress rollout flag because its transport is a
synthetic-only service binding.

Before a release, record a 90-second preview walkthrough of the visitor story and
run the live framing checks on the owner's preview. Record benchmark p50/p95
versus direct upstream with runtime, region, protocol and sample count in a
committed report. These remote measurements and recording have not been run;
there are no deployment performance numbers or live-demo claims in this repo.

## Prepared deployment workflow

The manual-only `.github/workflows/deploy-demo.yml` is inert on pushes and PRs.
It accepts only a dispatch on main, the explicit confirmation phrase and a
DEMO_DEPLOY_APPROVED repository variable. Configure required reviewers on its
`demo-preview` environment before use. Supply only a demo-account-scoped API token
and account ID, plus DEMO_PUBLIC_ORIGIN and DEMO_D1_ID variables. Provision/migrate
resources and set the demo vault secret manually first. The render script refuses
owner/custom origins and placeholder database IDs. Visitors remain disabled by
default even on an authorized dispatch. This workflow has not been invoked, and
no environment, token, resource or deployment has been configured here.
