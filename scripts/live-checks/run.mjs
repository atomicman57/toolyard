#!/usr/bin/env node
// Asks a deployed live-checks Worker to run, then prints a Markdown table for
// ADR-0003. See docs/live-checks.md. Exits 0 only if nothing failed or was skipped.
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "allow-skips": { type: "boolean", default: false },
  },
});
const token = process.env.LIVE_CHECK_TOKEN;
const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(2);
};
if (!values.url || !token)
  fail(
    "Usage: LIVE_CHECK_TOKEN=... run.mjs --url https://<worker> [--allow-skips]",
  );
const url = new URL(values.url);
if (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
  fail("The Worker URL must use https, because the request carries a token.");

const response = await fetch(url, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` },
  redirect: "error",
  signal: AbortSignal.timeout(120_000),
}).catch((error) => fail(`Request failed: ${error.message}`));
if (response.status !== 200)
  fail(
    `The Worker answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
  );
const results = await response.json();
const cell = (text) =>
  String(text)
    .replace(/[\r\n]+/g, " ")
    .replaceAll("|", "\\|");
process.stdout.write(`Run at ${new Date().toISOString()}\n\n`);
process.stdout.write("| Check | Result | Detail |\n| --- | --- | --- |\n");
for (const { name, status, detail } of results)
  process.stdout.write(`| ${cell(name)} | ${status} | ${cell(detail)} |\n`);
const count = (status) =>
  results.filter((result) => result.status === status).length;
process.stdout.write(
  `\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped, ${count("info")} informational\n`,
);
if (count("fail") || (count("skip") && !values["allow-skips"]))
  process.exitCode = 1;
