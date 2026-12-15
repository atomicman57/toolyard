#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AuditRow, verifyAudit } from "@toolyard/telemetry";
import { clientConfig, mcpEndpoint } from "./config.js";
import { connectLocal, connectorConfig } from "./connector.js";
import { stdioBridge } from "./stdio.js";
import {
  credentialStorage,
  readLocalConfig,
  readPrivate,
  savedAgentKey,
} from "./storage.js";

const directory = join(homedir(), ".config", "toolyard");
const authFile = join(directory, "owner.json");
const agentFile = join(directory, "agent.json");
interface Auth {
  origin: string;
  token: string;
}
const args = process.argv.slice(2);
const command = args.shift();
const argument = (flag: string) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const storage = credentialStorage(argument("--credential-storage"));
async function stdin() {
  let value = "";
  for await (const chunk of process.stdin) {
    value += String(chunk);
    if (value.length > 8192) throw new Error("Input too large");
  }
  return value.trim();
}
async function auth(): Promise<Auth> {
  const value = (await storage.read("owner", authFile)) as Auth;
  mcpEndpoint(value.origin);
  if (!/^tyo_[A-Za-z0-9_-]{43}$/.test(value.token))
    throw new Error("Invalid saved credentials");
  return value;
}
async function admin(path: string, method = "GET", body?: unknown) {
  const saved = await auth();
  const response = await fetch(`${saved.origin}/admin${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${saved.token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`Admin request refused (${response.status})`);
  return response.status === 204
    ? undefined
    : ((await response.json()) as unknown);
}
async function main() {
  if (command === "--version") {
    // One level up from src/, dist/ and the packed archive alike.
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    console.log(manifest.version);
    return;
  }
  if (command === "--help") {
    console.log(
      "toolyard login | config <client> | servers | agents | connect | stdio | audit verify\nUse --credential-storage file only for an explicit private-file fallback.",
    );
    return;
  }
  if (command === "config") {
    const origin = argument("--origin") ?? (await auth()).origin;
    process.stdout.write(clientConfig(args[0] ?? "", origin));
    return;
  }
  if (command === "login") {
    const origin = args[0] ?? "";
    mcpEndpoint(origin);
    const token = await stdin();
    if (!/^tyo_[A-Za-z0-9_-]{43}$/.test(token))
      throw new Error("Supply the owner token on stdin");
    const response = await fetch(`${origin}/admin/agents`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Owner sign-in refused");
    await response.body?.cancel();
    await storage.write("owner", authFile, { origin, token });
    console.log("Owner credentials saved privately.");
    return;
  }
  if (command === "servers") {
    console.log(JSON.stringify(await admin("/servers"), null, 2));
    return;
  }
  if (command === "agents") {
    if (args[0] === "issue" || args[0] === "rotate") {
      const result = (await admin(
        args[0] === "issue"
          ? "/agents"
          : `/agents/${encodeURIComponent(args[1] ?? "")}/rotate`,
        "POST",
        args[0] === "issue" ? { name: args[1] ?? "Agent" } : {},
      )) as { id: string; key: string };
      await storage.write("agent", agentFile, {
        origin: (await auth()).origin,
        id: result.id,
        key: result.key,
      });
      console.log(
        "Agent key saved privately; configure the agent's profiles before use.",
      );
      return;
    }
    if (args[0] === "revoke") {
      await admin(
        `/agents/${encodeURIComponent(args[1] ?? "")}/revoke`,
        "POST",
        {},
      );
      console.log("Agent revoked.");
      return;
    }
    console.log(JSON.stringify(await admin("/agents"), null, 2));
    return;
  }
  if (command === "connect") {
    const origin = argument("--origin") ?? (await auth()).origin;
    const device = argument("--device");
    const file = argument("--token-file");
    const configFile = argument("--config");
    if (!device || !file || !configFile)
      throw new Error("connect needs --device, --token-file and --config");
    const value = (await readPrivate(file)) as { token?: string };
    if (!value.token) throw new Error("Missing device token");
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    process.once("SIGTERM", () => controller.abort());
    await connectLocal(
      origin,
      device,
      value.token,
      connectorConfig(await readLocalConfig(configFile)),
      controller.signal,
    );
    return;
  }
  if (command === "stdio") {
    const url = argument("--url");
    if (!url) throw new Error("stdio needs --url");
    const endpoint = new URL(url);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.pathname !== "/mcp" ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password
    )
      throw new Error("Invalid MCP endpoint");
    const key =
      process.env["TOOLYARD_AGENT_KEY"] ??
      savedAgentKey(await storage.read("agent", agentFile), endpoint.origin);
    if (!/^ty_(test|live)_[A-Za-z0-9_-]{43}$/.test(key))
      throw new Error("Missing agent key");
    await stdioBridge(url, key);
    return;
  }
  if (command === "audit" && args[0] === "verify") {
    const file = args[1];
    const workspace = args[2];
    if (!file || !workspace)
      throw new Error("audit verify needs a JSON rows file and workspace ID");
    const rows = JSON.parse(await readFile(file, "utf8")) as AuditRow[];
    if (!verifyAudit(workspace, rows))
      throw new Error("Audit verification failed");
    console.log(`Verified ${rows.length} audit events.`);
    return;
  }
  throw new Error(
    "Commands: login, config, servers, agents, connect, stdio, audit verify",
  );
}
main().catch(() => {
  process.stderr.write(
    "Toolyard command failed. Check command arguments, private credentials and gateway availability.\n",
  );
  process.exitCode = 1;
});
