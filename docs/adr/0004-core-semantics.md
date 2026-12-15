# ADR-0004: Canonical JSON, exposed names, fingerprints, risk and policy

Status: accepted. Implemented in `packages/core`.

## Context

Every access decision rests on four questions: are these two JSON values the same,
what is this tool called, is this the definition the owner approved, and may this
agent call it? The answers have to be identical in every isolate and release.
Upstream names, definitions and annotations are untrusted input to all four.

## Decision

**Core is pure.** No I/O, no dependencies and no platform globals, with 100% branch
coverage enforced in `vitest.config.ts`. WebCrypto is therefore unavailable, and
exposed names need a synchronous digest, so core carries a small SHA-256. It hashes
only public text. Tests compare it with the FIPS vectors and `node:crypto`. Keys
and tokens keep using WebCrypto.

**Canonical JSON** follows RFC 8785. It refuses what JSON can't represent exactly
(non-finite numbers, lone surrogates, class instances) and nesting beyond 128
levels. Text isn't Unicode-normalized, because visually equal strings can mean
different things to an upstream.

**Exposed names** are `<slug>__<tool>` when that fits 64 characters of
`[a-zA-Z0-9_-]` and can be split back unambiguously. Otherwise the name is cut to 43
characters and ends in `_` plus 80 bits of SHA-256 over the exact pair. Names that
merely look hashed are hashed too, so a server can't choose a tool name that
collides with another tool's. Names are a compatibility surface: changing the
scheme breaks agents' saved configuration.

**Fingerprints** are the SHA-256 of the canonical `name`, `description`,
`inputSchema`, `outputSchema` and `annotations`. A tool's display `title` isn't
covered; agents are served the approved text, so it can't drift either.

**Risk** is `read`, `write`, `destructive`, `money` or `message`. The owner's setting
wins. Without one it is guessed from annotations using the MCP defaults, and
missing, malformed or contradictory hints mean `destructive`. `money` and `message`
are never guessed. The owner's setting is stored apart from the catalog, so an
upstream can't shed it by removing a tool and adding it back. Changing the
server's URL clears it.

**Policy**, for the rules whose server and tool globs both match:

1. Nothing matches: deny.
2. A rule is overridden by one that is at least as specific on both sides and more
   specific on one. An exact name is the most specific, then more literal
   characters, then more `?`.
3. Any remaining deny wins.
4. Then the highest `priority` wins, and approve beats allow at equal priority.
5. If the winner is an allow from a wildcard tool glob and the risk isn't `read`,
   the result is approve.

| Rules for `bank` / `get_balance`                      | Result  |
| ----------------------------------------------------- | ------- |
| none                                                  | deny    |
| `bank/*` deny, `bank/get_balance` allow               | allow   |
| `bank/get_balance` allow (priority 1000) and deny (0) | deny    |
| `*/get_balance` deny, `bank/*` allow                  | deny    |
| `bank/get_balance` allow (6) and approve (5)          | allow   |
| `*/*` allow, risk `read`                              | allow   |
| `*/*` allow, any other risk                           | approve |

## Consequences

- `priority` never overrides a more specific rule or a deny. It only settles
  approve against allow.
- When one rule is more specific about the server and another about the tool,
  neither overrides the other and the stricter effect applies. Total orders were
  rejected because either choice would silently drop a deny the owner wrote.
- `*/*` allow is safe to write: it covers read-only tools and sends the rest to
  approval. To let an agent run a consequential tool unattended, name the tool.
- An upstream that falsely claims `readOnlyHint` can pass rule 5. The claim is part
  of the fingerprint and is shown at definition review, where the owner can set the
  real risk.
