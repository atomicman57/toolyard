export const CLIENTS = [
  "cursor",
  "claude-desktop",
  "claude-code",
  "codex",
  "vscode",
  "gemini",
] as const;
export type ClientName = (typeof CLIENTS)[number];
export function mcpEndpoint(origin: string): string {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.username ||
    url.password
  )
    throw new Error("Expected a bare HTTPS origin");
  return `${origin}/mcp`;
}
/** Configs reference credentials; they never embed a bearer value. */
export function clientConfig(client: string, origin: string): string {
  const url = mcpEndpoint(origin);
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  switch (client) {
    case "cursor":
      return json({
        mcpServers: {
          toolyard: {
            url,
            headers: { Authorization: "Bearer ${env:TOOLYARD_AGENT_KEY}" },
          },
        },
      });
    case "claude-code":
      return json({
        mcpServers: {
          toolyard: {
            type: "http",
            url,
            headers: { Authorization: "Bearer ${TOOLYARD_AGENT_KEY}" },
          },
        },
      });
    case "gemini":
      return json({
        mcpServers: {
          toolyard: {
            httpUrl: url,
            headers: { Authorization: "Bearer ${TOOLYARD_AGENT_KEY}" },
            trust: false,
          },
        },
      });
    case "vscode":
      return json({
        inputs: [
          {
            id: "toolyard-key",
            type: "promptString",
            description: "Toolyard agent key",
            password: true,
          },
        ],
        servers: {
          toolyard: {
            type: "http",
            url,
            headers: { Authorization: "Bearer ${input:toolyard-key}" },
          },
        },
      });
    case "codex":
      return `[mcp_servers.toolyard]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "TOOLYARD_AGENT_KEY"\n`;
    case "claude-desktop":
      return json({
        mcpServers: {
          toolyard: { command: "toolyard", args: ["stdio", "--url", url] },
        },
      });
    default:
      throw new Error(`Supported clients: ${CLIENTS.join(", ")}`);
  }
}
