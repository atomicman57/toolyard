import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CheckResult } from "../scripts/live-checks/checks";

const run = promisify(execFile);
const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const origin = "origin.live-checks.example";
const token = "synthetic-live-check-token-0123456789";
let directory: string;
let server: { close(): void; address(): unknown };
let mf: Miniflare;

/** Real workerd sockets and real TLS, with a certificate made for this run. */
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "toolyard-live-checks-"));
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const ca = join(directory, "ca.pem");
  const caKey = join(directory, "ca-key.pem");
  const newKey = ["-newkey", "rsa:2048", "-nodes", "-days", "2"];
  await run("openssl", [
    ...["req", "-x509", ...newKey, "-subj", "/CN=Synthetic live-check CA"],
    ...["-keyout", caKey, "-out", ca],
  ]);
  await run("openssl", [
    ...["req", "-x509", ...newKey, "-subj", `/CN=${origin}`],
    ...["-CA", ca, "-CAkey", caKey, "-keyout", key, "-out", cert],
    ...["-addext", `subjectAltName=DNS:${origin}`],
    ...["-addext", "basicConstraints=critical,CA:FALSE"],
    ...["-addext", "extendedKeyUsage=serverAuth"],
  ]);
  // Miniflare reads extra trust anchors once, when it is first imported.
  process.env["NODE_EXTRA_CA_CERTS"] = ca;
  const { Miniflare } = await import("miniflare");
  // @ts-expect-error: a plain script with no declarations.
  const { startOrigin } = await import("../scripts/live-checks/origin.mjs");
  server = await startOrigin({
    cert: await readFile(cert),
    key: await readFile(key),
    port: 0,
    // Dual stack where the host has IPv6.
    host: undefined,
  });
  const bundle = await build({
    entryPoints: [path("fixtures/live-checks-worker.ts")],
    bundle: true,
    write: false,
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    target: "es2023",
  });
  const text = (value: string) => ({ type: "text" as const, value });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "live-checks",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_als"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents: bundle.outputFiles[0]?.text ?? "",
              },
            },
          },
          env: {
            PORT: text(String((server.address() as AddressInfo).port)),
            ORIGIN_HOST: text(origin),
            LIVE_CHECK_TOKEN: text(token),
          },
        },
      },
    ],
  });
}, 60_000);
afterAll(async () => {
  await mf?.dispose();
  server?.close();
  await rm(directory, { recursive: true, force: true });
});

it("passes every check against a local TLS origin through workerd sockets", async () => {
  const response = await mf.dispatchFetch("https://live.test/local");
  const results = (await response.json()) as CheckResult[];
  expect(
    results.map(({ name, status }) => `${status}: ${name}`),
    JSON.stringify(results, null, 2),
  ).toEqual([
    "pass: DNS over HTTPS",
    "pass: connect() accepts an IPv4 literal on port 443",
    "pass: connect() accepts an IPv6 literal on port 443",
    "pass: startTls() sends expectedServerHostname as SNI",
    "pass: startTls() rejects a certificate for another name",
    "pass: Content-Length truncation is an error",
    "pass: oversized headers are refused",
    "pass: both Content-Length and Transfer-Encoding are refused",
    "pass: an HTTP/1.0 body is read until close",
    "pass: a chunked stream arrives as it is sent, and abort ends it",
    "info: connect() to a Cloudflare address",
  ]);
});
it("refuses to run unconfigured or without the token", async () => {
  const status = async (route: string, authorization?: string) =>
    (
      await mf.dispatchFetch(`https://live.test${route}`, {
        ...(authorization ? { headers: { Authorization: authorization } } : {}),
      })
    ).status;
  expect(await status("/unconfigured", `Bearer ${token}`)).toBe(503);
  expect(await status("/entry")).toBe(401);
  expect(await status("/entry", "Bearer wrong")).toBe(401);
  // Authenticated, but only POST runs the checks.
  expect(await status("/entry", `Bearer ${token}`)).toBe(405);
});

it("reports results as Markdown and fails on a failed or skipped check", async () => {
  let results: CheckResult[] = [];
  let authorization: string | undefined;
  const worker: Server = createServer((request, response) => {
    authorization = request.headers.authorization;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(results));
  });
  await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(worker.address() as AddressInfo).port}`;
  const report = (...flags: string[]) =>
    run(
      process.execPath,
      [path("../scripts/live-checks/run.mjs"), "--url", url, ...flags],
      { env: { LIVE_CHECK_TOKEN: token } },
    ).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error: { code: number; stdout: string }) => error,
    );
  try {
    results = [{ name: "a", status: "pass", detail: "x|y" }];
    const passed = await report();
    expect(passed.code).toBe(0);
    expect(passed.stdout).toContain("| a | pass | x\\|y |");
    expect(passed.stdout).not.toContain(token);
    expect(authorization).toBe(`Bearer ${token}`);
    results = [{ name: "b", status: "skip", detail: "" }];
    expect((await report()).code).toBe(1);
    expect((await report("--allow-skips")).code).toBe(0);
    results = [{ name: "c", status: "fail", detail: "" }];
    expect((await report("--allow-skips")).code).toBe(1);
  } finally {
    worker.close();
  }
});
