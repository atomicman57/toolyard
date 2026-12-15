# Local stdio servers

Issue a device with owner-authenticated `POST /admin/devices` and a display name.
Save its one-time token in a permission-restricted local file. Register a server
with `transport: "connector"`, its `connectorId`, `authKind: "none"`, no URL and a
unique server ID/slug. The device can serve only servers bound to it. Sync and
approve its catalog, then attach a least-privilege profile to an agent as usual.

The CLI's `connect` command takes a local JSON allow-list:

```json
{ "local-tools": { "command": "node", "args": ["synthetic-server.mjs"] } }
```

Use that registered server's ID as the key. Commands run without a shell. Only
PATH and explicitly configured environment values are inherited. Never put real
credentials in a committed config. The process dials WSS outbound and opens no
local port. Stop it to close all children. Reconnection does not replay calls.
Revoke a lost device with `POST /admin/devices/<id>/revoke`; existing and future
connections then fail. See [the design and limits](adr/0009-local-connector.md).
