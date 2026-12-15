# CLI and client configuration

Build with `pnpm build`, then use `node packages/cli/dist/main.js` from the checkout
(or link the package locally to install the `toolyard` command). No package has been
published. `pnpm pack:cli` builds a locally installable standalone archive named
`toolyard-0.1.0.tgz` under `artifacts/`; packing never publishes it. `toolyard --version`
checks its version and `--help` lists commands. Commands never deploy, provision resources or invoke an LLM.

```sh
toolyard login https://gateway.example < owner-token.txt
toolyard servers
toolyard agents issue coding-agent
toolyard config cursor --origin https://gateway.example
toolyard agents revoke AGENT_ID
toolyard connect --origin https://gateway.example --device DEVICE_ID --token-file device.json --config local-servers.json
toolyard audit verify audit-rows.json WORKSPACE_ID
```

Login verifies the owner credential before saving it. It and the other owner commands
need `/admin` to be reachable; see [deployment](deployment.md#reaching-admin-from-the-cli). Agent issue/rotate saves the
one-time key privately rather than printing it. Profiles still need to be assigned
through the owner API or dashboard. Revocation takes effect on the next request.
The default credential backend is the native OS store through `@napi-rs/keyring`
(macOS Keychain, Windows Credential Manager, Linux Secret Service). Tests inject
a fake backend and never touch a real credential store. If unavailable or locked,
the command fails without downgrading. Explicitly pass `--credential-storage file`
on each command to use the private-file fallback: owner-only directory, mode 0600,
atomic rename and symlink refusal. Saved agent keys include their gateway origin;
unbound legacy files require reissue/rotation. The stdio bridge refuses another
origin and redirects. Do not commit credential files or pass secrets as arguments.

`config` accepts cursor, claude-desktop, claude-code, codex, vscode and gemini. It
prints a snippet to merge into the client's existing configuration, never overwrites
it, and never embeds a bearer value. Export TOOLYARD_AGENT_KEY securely in the
client's environment for Cursor, Claude Code, Codex and Gemini. VS Code prompts for
the key as a password input. Desktop uses the bundled `toolyard stdio` bridge, which
reads the environment or the privately saved agent key; ensure the command is on
Desktop's PATH. The bridge's stdout is MCP only. Remote clients may alternatively
use the gateway's OAuth sign-in and owner consent.

Formats checked against the current first-party documentation on 2026-12-15:
[Cursor MCP](https://cursor.com/docs/context/mcp),
[Claude Code](https://code.claude.com/docs/en/mcp),
[Codex](https://learn.chatgpt.com/docs/extend/mcp),
[VS Code](https://code.visualstudio.com/docs/agent-customization/mcp-servers),
[Gemini](https://geminicli.com/docs/tools/mcp-server/).
Desktop deliberately uses the portable stdio format instead of assuming support for
remote HTTP entries in its local JSON file. Snapshot tests pin each emitted shape;
these are configuration tests, not a claim that every desktop application was run.
