#!/usr/bin/env node
// Test origin for docs/live-checks.md: answers fixed paths with hand-written bytes,
// several of them deliberately invalid. Serves nothing else and stores nothing.
import { readFileSync } from "node:fs";
import { createServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const head = (...lines) => `${lines.join("\r\n")}\r\n\r\n`;
const ok = "HTTP/1.1 200 OK";
const responses = {
  "/ok": () => `${head(ok, "Content-Length: 2")}ok`,
  "/sni": (socket) => {
    const name = socket.servername || "none";
    return `${head(ok, `Content-Length: ${name.length}`)}${name}`;
  },
  "/truncated": () => `${head(ok, "Content-Length: 10")}short`,
  "/oversized-headers": () =>
    `${head(ok, `X-Padding: ${"x".repeat(64 * 1024)}`, "Content-Length: 2")}ok`,
  "/both-framings": () =>
    `${head(ok, "Content-Length: 12", "Transfer-Encoding: chunked")}2\r\nok\r\n0\r\n\r\n`,
  "/http10": () => `${head("HTTP/1.0 200 OK")}read to close`,
};

/** Resolves to a listening TLS server. */
export function startOrigin({ cert, key, port = 443, host }) {
  const server = createServer({ cert, key, ALPNProtocols: ["http/1.1"] });
  server.on("secureConnection", (socket) => {
    let request = "";
    // Peers hang up in the middle of the broken responses; that is the point.
    socket.on("error", () => {});
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on("data", (chunk) => {
      request += chunk.toString("latin1");
      if (request.length > 16 * 1024) socket.destroy();
      if (!request.includes("\r\n\r\n")) return;
      socket.removeAllListeners("data");
      socket.resume();
      const path = request.split(" ")[1] ?? "";
      if (path === "/stream") {
        socket.write(
          `${head(ok, "Content-Type: text/event-stream", "Transfer-Encoding: chunked")}9\r\ndata: 1\n\n\r\n`,
        );
        return;
      }
      const respond = Object.hasOwn(responses, path)
        ? responses[path]
        : () => head("HTTP/1.1 404 Not Found", "Content-Length: 0");
      socket.end(respond(socket), "latin1");
    });
  });
  server.on("tlsClientError", () => {});
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      cert: { type: "string" },
      key: { type: "string" },
      port: { type: "string", default: "443" },
    },
  });
  if (!values.cert || !values.key) {
    process.stderr.write(
      "Usage: origin.mjs --cert fullchain.pem --key privkey.pem [--port 443]\n",
    );
    process.exit(2);
  }
  await startOrigin({
    cert: readFileSync(values.cert),
    key: readFileSync(values.key),
    port: Number(values.port),
  });
  process.stdout.write(`Live-check origin listening on port ${values.port}\n`);
}
