import { mkdir, writeFile } from "node:fs/promises";
import { arch, platform } from "node:os";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { e2eSandbox } from "../e2e/support";

it("records a local synthetic comparison without a performance threshold", async () => {
  const gateway = await e2eSandbox();
  const direct = new Client(
    { name: "local-benchmark", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  try {
    await gateway.approveTools();
    const agent = await gateway.issueAgent("Local benchmark", [
      { toolGlob: "echo", effect: "allow" },
    ]);
    const proxied = await gateway.connect(agent.key);
    const fake = await gateway.sandbox.mf.getWorker("fake");
    await direct.connect(
      new StreamableHTTPClientTransport(new URL("https://fake.example/mcp"), {
        requestInit: {
          headers: { Authorization: "Bearer fake-downstream-credential" },
        },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const response = await fake.fetch(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            ...(request.body ? { body: await request.text() } : {}),
          });
          return new Response(response.body as unknown as BodyInit, {
            status: response.status,
            headers: Object.fromEntries(response.headers),
          });
        },
      }),
    );
    const samples: Record<string, number[]> = { direct: [], gateway: [] };
    for (let i = 0; i < 60; i++) {
      // Alternate order to reduce warmup/order bias; first ten pairs are warmup.
      for (const route of i % 2
        ? ["gateway", "direct"]
        : ["direct", "gateway"]) {
        const start = performance.now();
        const result = await (route === "gateway" ? proxied : direct).callTool({
          name: route === "gateway" ? "demo__echo" : "echo",
          arguments: { message: "synthetic benchmark" },
        });
        expect(result.isError).not.toBe(true);
        if (i >= 10) samples[route]!.push(performance.now() - start);
      }
    }
    const summarize = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return {
        samples: sorted.length,
        p50Ms: Number(sorted[Math.floor(sorted.length * 0.5)]!.toFixed(3)),
        p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1]!.toFixed(3)),
      };
    };
    await mkdir("docs/verification", { recursive: true });
    await writeFile(
      "docs/verification/local-benchmark.json",
      `${JSON.stringify({ scope: "Local Miniflare synthetic echo, API-key authentication, no audit queue; not a deployed latency claim", runtime: { node: process.version, platform: platform(), arch: arch() }, protocol: "2026-07-28", warmupPairs: 10, order: "alternating", direct: summarize(samples["direct"]!), gateway: summarize(samples["gateway"]!), notes: "Gateway includes D1 profile checks, live definition recheck and two worker boundaries. Direct has one boundary. No LLM, external network, paid provider or real data. Deployment benchmark remains an operator release task." }, null, 2)}\n`,
    );
  } finally {
    await direct.close().catch(() => {});
    await gateway.dispose();
  }
});
