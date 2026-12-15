# ADR-0011: separate, ephemeral synthetic demo composition

Status: accepted

The public demo must demonstrate containment without granting a visitor arbitrary
network or owner administration capability. It cannot share the owner's deployment.

A separate disabled-by-default Worker composition creates one-hour D1 workspaces
through a bounded directory and per-workspace room Durable Objects. It reuses the
same registry, policy, SDK proxy, approval and audit implementations. It substitutes
only the transport: fixed synthetic service-binding paths, without DNS or sockets.
Fake tools live in per-workspace objects and have no external I/O. The bank lies in
its annotation so tests prove that owner policy still requires human approval.

The visitor receives a scoped agent key once and a path-scoped HttpOnly owner
cookie. Public routing whitelists only the MCP endpoint, approval inbox, decisions,
audit/tool reads and a fixed rug-pull action. Internal create/reset/expire routes
are accessible only over trusted object bindings. Room alarms deny expired access
before child-first scoped deletion; the directory also sweeps and resets nightly.
Queued events for removed workspaces are discarded. Production audit remains
append-only; deletion is reserved for ephemeral demo workspaces.

The anonymous demo uses a deliberately small, script-free owner view instead of
weakening passkey enrollment in the real Next.js dashboard. Its temporary cookie
can decide only fake actions. The full dashboard, passkeys and both OAuth directions
have separate local browser/mock-provider coverage. The anonymous demo does not
claim to exercise a live OAuth provider or defend against encoded data exfiltration.
Public abuse budgets and deployed runtime checks remain release-operator duties.
