# Development

## Requirements and commands

Use Node 24 (exact local/CI version in `.node-version`) and pnpm 12.29.0.
Install that pnpm version with your usual package-manager provisioning method.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs Biome lint/format checks, offline documentation-link validation,
Turborepo package typechecks, root tooling typechecks, Vitest with V8 coverage, and TypeScript compilation to each package’s `dist/`.
`pnpm format` applies formatting. `pnpm test:watch` starts Vitest in watch mode.
`pnpm audit:deps` is available locally and is non-blocking in CI.

The db/vault packages implement scoped local D1 storage and WebCrypto encryption.
The gateway and proxy use the official MCP SDK with decisions from `@toolyard/core`.
The default Worker fails closed until it is composed.
Other apps/packages remain private placeholders; nothing is published or deployed. Platform types are deliberately opt-in: pure core
has neither Node nor Workers globals. Shared compiler regression tests exercise
strict null checks, checked indexing, exact optional properties, and implicit any,
complete return paths, explicit index-signature access, and resolved side-effect
imports, including a valid narrowed program so a broken compiler cannot pass by rejecting
everything. These are tooling tests, not application/security/conformance tests.

Coverage reports go to `coverage/`. Storage and vault regressions run with local
Miniflare D1 and WebCrypto. `packages/core` must keep
100% coverage; `vitest.config.ts` enforces it. Its property tests use fast-check,
which prints the seed and path needed to replay a failure.

## Package boundaries and future CI

The layout follows the planned apps/{gateway,dashboard,demo-servers} and
packages/{core,db,vault,proxy,telemetry,cli,testkit,config} boundaries. Dependencies
will be declared with `workspace:*` as implementations are introduced. Do not
predefine contracts without a concrete consumer.

Gateway: Workers, Hono and MCP SDK; storage: D1/Drizzle; coordination: Durable
Objects; events: Queues; dashboard: Next.js 16 via OpenNext over a service binding.
Framework dependencies arrive in their implementation PRs, not this skeleton.

CI needs no configured secrets: read-only checkout, frozen dependency install,
local Turborepo task caching in Actions, lint/typecheck/test, coverage artifact,
CodeQL, and a non-blocking dependency audit. CodeQL alone uses GitHub's automatic
scoped token for security-event upload. No deploy/release workflow or resources
exist. Add Workers integration, conformance, E2E, and security regression gates
alongside the real features they exercise; never mark missing features as passing.

`pnpm build` compiles package entry points to JavaScript.
The config package contains shared JSON only and has no compilation task.
See [protocol support](protocol-support.md) for the gateway factory and conformance
baseline. Worker integration uses two local Workers, D1 and a fake bearer server.

`pnpm lint` includes a structural SQL-boundary guard: database imports and SQL
query methods belong in `packages/db`, with exceptions for test files that seed
local databases. It is a development check, not a replacement for authorization.
Use `pnpm db:generate` after schema changes and review the generated migration.
See [ADR-0002](adr/0002-cloudflare-hosting-and-d1.md) for scope and vault decisions.
