# @toolyard/core

Reserved for the owner's pure TypeScript implementation in
[issue #2](https://github.com/atomicman57/toolyard/issues/2).

The current entry exports **types only** for the gateway's concrete naming and
policy dependencies. Callers inject the implementation and fail closed without
it. No canonical JSON, fingerprints, naming algorithm, policy precedence or risk
defaults are implemented here. Test doubles live only in test fixtures. The owner
implementation must add the planned branch-coverage gate and property tests.
