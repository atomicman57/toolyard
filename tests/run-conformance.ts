import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath, URL } from "node:url";

/** Loopback-only bridge adds the fake test key; no auth bypass in the gateway. */
export async function runConformance(
  localFetch: typeof fetch,
  token: string,
): Promise<{ code: number | null; output: string }> {
  const bridge = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers))
        if (value && name !== "host")
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      headers.set("Authorization", `Bearer ${token}`);
      const body = Buffer.concat(chunks);
      const result = await localFetch(
        `http://localhost${request.url ?? "/mcp"}`,
        {
          method: request.method ?? "GET",
          headers,
          ...(body.length ? { body } : {}),
        },
      );
      response.writeHead(result.status, Object.fromEntries(result.headers));
      // All active scenarios use finite responses; no long-lived subscription in this slice.
      response.end(new Uint8Array(await result.arrayBuffer()));
    } catch {
      response.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const address = bridge.address();
  if (!address || typeof address === "string")
    throw new Error("Missing loopback listener");
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL(
              "../node_modules/@modelcontextprotocol/conformance/dist/index.js",
              import.meta.url,
            ),
          ),
          "server",
          "--url",
          `http://127.0.0.1:${address.port}/mcp`,
          "--expected-failures",
          "tests/conformance-baseline.yaml",
          "--output-dir",
          "coverage/conformance",
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 },
      );
      let output = "";
      child.stdout.on("data", (data: Buffer) => {
        output += data.toString();
      });
      child.stderr.on("data", (data: Buffer) => {
        output += data.toString();
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    });
  } finally {
    bridge.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      bridge.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
