# Profiles and agent keys

These routes extend the registry coordinator's authenticated owner admin API.
They cannot be called with an MCP agent key. All responses use `no-store`.
The production entry remains closed pending admin-session, vault and
verified address-pinning transport composition. OAuth and action approvals are
reserved for owner issues #3/#4.

| Operation                                    | Route and body                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------ |
| List profiles                                | GET `/admin/profiles`                                                                |
| Create profile                               | POST `/admin/profiles` with `name`                                                   |
| Delete profile and cascade rules/memberships | DELETE `/admin/profiles/:id`                                                         |
| List rules                                   | GET `/admin/profiles/:id/rules`                                                      |
| Add rule                                     | POST `/admin/profiles/:id/rules` with `serverGlob`, `toolGlob`, `effect`, `priority` |
| Remove rule                                  | DELETE `/admin/profiles/:id/rules/:ruleId`                                           |
| List agents (no hashes/full keys)            | GET `/admin/agents`                                                                  |
| Issue an agent key                           | POST `/admin/agents` with `name`                                                     |
| Replace memberships                          | PUT `/admin/agents/:id/profiles` with `profileIds`                                   |
| Read memberships                             | GET `/admin/agents/:id/profiles`                                                     |
| Revoke key                                   | POST `/admin/agents/:id/revoke`                                                      |
| Rotate key                                   | POST `/admin/agents/:id/rotate`                                                      |
| Key audit trail                              | GET `/admin/agents/:id/events`                                                       |

Issue returns `{id, key}` once. Keys contain 32 cryptographically random bytes,
encoded as `ty_live_` plus 43 base64url characters. D1 holds a SHA-256 hash and
12-character display prefix, never the full key. Save the returned key securely;
there is no recovery endpoint. Rotation returns `{id, key}` with a new key, keeps
the agent's id and memberships, invalidates the old key immediately and closes
streams opened with it. Revoke answers `{revoked: true}`; revoking or rotating an
already revoked agent returns 409 `agent_revoked`, and an unknown agent 404.
Every issue, rotation and revocation appends an event (`issued`, `rotated`,
`revoked`) with the key's display prefix and time, written in the same D1 batch
as the key change; events never contain hashes or full keys. Revocation is checked in D1 on every MCP request,
including GET and subscription setup; it also closes the agent's open fan-out
streams. Existing in-flight downstream calls are not canceled retroactively.

Revocation also deletes the agent's profile memberships in the same batch. The
agent row and its key audit trail stay readable for 30 days; after that, each
maintenance run (every five minutes) deletes up to 100 expired revoked agents and
their events, oldest first. The same run closes any change stream a revoked agent
still holds, for example after an interrupted revocation. A cleanup failure is
logged as `registry.agents.cleanup_failed` and retried on the next run. Export the
trail before 30 days if you need to keep it longer.

New agents have no profiles and therefore no grants. Membership replacement is a
single D1 batch and rejects foreign, missing, duplicate or revoked associations.
Composite foreign keys bind profiles, rules and agents to the same workspace.
Budgets: 1,000 active (unrevoked) agents, 64 profiles, 64 memberships per agent, and 256 total rules
per workspace. Rule priorities are integers 0–1000; globs are capped at 128
characters of `A–Z a–z 0–9 _ - * ?`, and may not contain `**`. Profile
names are unique per workspace (409 `profile_exists`). Limits answer 409
(`agent_limit`, `profile_limit`, `rule_limit`); malformed JSON or a non-object
body answers 400 `invalid_request`. These are storage/input limits, not a second
policy implementation.

Rules are evaluated by `@toolyard/core`: the most specific matching rule wins, deny
wins at equal specificity, and no match means deny.
[ADR-0004](adr/0004-core-semantics.md) has the full precedence table. `priority`
only settles approve against allow between equally specific rules. A wildcard
`toolGlob` grants read-only tools; for anything else it means approval, so name a
tool exactly to allow it outright. Globs are matched by the gateway against the
server's slug and the upstream's own tool name, case-sensitively. Characters a glob
can't contain, such as `.`, are matched with `?` or `*`.

The gateway loads one current rule snapshot per authenticated request and uses it
for listing and calls.
Deny and approval-required decisions remain hidden; guessing their exposed name
returns `Tool not found`. Definition pinning is still required before any allow
decision exposes a tool. Membership/rule/profile edits fan out invalidations and
take effect on the next request in every isolate, without an authorization cache.

Tests run two real gateway Workers against shared D1 and a Durable Object. They
verify no initial grants, different agents' exact catalogs, denied name guessing, a
routed allowed call, cross-isolate membership updates, pending approval containment,
workspace ownership, deletion cascades, hash-only persistence, key revocation and
stream closure. `tests/core.test.ts` covers the policy semantics.
