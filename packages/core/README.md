# @toolyard/core

Pure TypeScript with no I/O, dependencies or platform globals: canonical JSON,
exposed tool names, definition fingerprints, risk defaults and the policy engine.
[ADR-0004](../../docs/adr/0004-core-semantics.md) records the semantics and the
precedence table.

`vitest.config.ts` enforces 100% coverage for this package. `tests/core.test.ts`
holds the precedence table, the hash vectors and the property tests.
