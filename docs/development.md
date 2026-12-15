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
The production Worker is composed but stays disabled unless both enable gates and
all bindings/secrets are supplied. The Next console, CLI, outbound connector and
synthetic demo are implemented; packages remain private workspace sources.
`pnpm pack:cli` builds a standalone `toolyard` archive without publishing it. Platform types are deliberately opt-in: pure core
has neither Node nor Workers globals. Shared compiler regression tests exercise
strict null checks, checked indexing, exact optional properties, and implicit any,
complete return paths, explicit index-signature access, and resolved side-effect
imports, including a valid narrowed program so a broken compiler cannot pass by rejecting
everything. These are tooling tests, not application/security/conformance tests.

Coverage reports go to `coverage/`. Storage and vault regressions run with local
Miniflare D1 and WebCrypto. `packages/core` must keep
100% coverage; `vitest.config.ts` enforces it. Its property tests use fast-check,
which prints the seed and path needed to replay a failure.

## Package boundaries and CI

The layout follows the planned apps/{gateway,dashboard,demo-servers} and
packages/{core,db,vault,proxy,telemetry,cli,testkit,config} boundaries. Internal dependencies use `workspace:*`. Keep pure core free of runtime I/O.

Gateway: Workers, Hono and MCP SDK; storage: D1/Drizzle; coordination: Durable
Objects; events: Queues; dashboard: Next.js 16 via OpenNext over a service binding.
Framework and SDK versions are pinned in the lockfile.

CI needs no configured secrets: read-only checkout, frozen dependency install,
local Turborepo task caching in Actions, lint/typecheck/test, coverage artifact,
CodeQL, and a non-blocking dependency audit. CodeQL alone uses GitHub's automatic
scoped token for security-event upload. No deploy/release workflow provisions resources. Workers integration, conformance
baselines, E2E, browser and security regressions run locally in CI. Never mark
untested runtime behavior as passing.

`pnpm build` compiles package entry points to JavaScript.
The config package contains shared JSON only and has no compilation task.
See [protocol support](protocol-support.md) for the gateway factory and conformance
baseline. Worker integration uses two local Workers, D1 and a fake bearer server.

`pnpm lint` includes a structural SQL-boundary guard: database imports and SQL
query methods belong in `packages/db`, with exceptions for test files that seed
local databases. It is a development check, not a replacement for authorization.
Use `pnpm db:generate` after schema changes and review the generated migration.
See [ADR-0002](adr/0002-cloudflare-hosting-and-d1.md) for scope and vault decisions.

See [release gates](release-checklist.md), [demo](demo.md) and [threat model](threat-model.md).
`pnpm bench:local` is an opt-in synthetic comparison and rewrites its committed
local report; it is not a CI timing gate. No deployed latency claim is implied.
