# @toolyard/vault

WebCrypto AES-256-GCM envelope encryption with a per-secret DEK, independent IVs,
and AAD bound to workspace/server/field. `seal` and `open` handle bytes; `rewrap`
rotates the KEK without re-encrypting the value. KEKs must be non-extractable,
256-bit AES-GCM keys supplied by a trusted keyring backed by Worker secrets.

Plaintext belongs only in trusted memory for immediate downstream injection.
Never serialize a keyring, plaintext or provider errors into logs/responses.
The public error is deliberately generic and carries no provider cause.

`pnpm test` covers AAD swaps, tampering, invalid keys and old-key retirement.
See [ADR-0002](../../docs/adr/0002-cloudflare-hosting-and-d1.md) for rotation
persistence, key retirement and JavaScript zeroization limits. OAuth token refresh
and human approvals remain in owner issues [#3](https://github.com/atomicman57/toolyard/issues/3)
and [#4](https://github.com/atomicman57/toolyard/issues/4).
