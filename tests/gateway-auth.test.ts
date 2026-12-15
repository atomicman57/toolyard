import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  apiKey,
  clientBucket,
  RATE_LIMIT_PERIOD_SECONDS,
} from "../apps/gateway/src/app";

const key = `ty_test_${"a".repeat(43)}`;

describe("API key parsing", () => {
  it.each(["Bearer", "bearer", "BEARER", "bEaReR"])(
    "accepts the case-insensitive %s scheme",
    (scheme) => expect(apiKey(`${scheme} ${key}`)).toBe(key),
  );
  it.each([
    undefined,
    "",
    key,
    `Basic ${key}`,
    `Bearer  ${key}`,
    `Bearer ${key} `,
    `Bearer ${key.toUpperCase()}`,
    `Bearer TY_TEST_${"a".repeat(43)}`,
    `Bearer ty_prod_${"a".repeat(43)}`,
    `Bearer ty_test_${"a".repeat(42)}`,
    `Bearer ty_test_${"a".repeat(42)}=`,
  ])("rejects %s", (header) => expect(apiKey(header)).toBeUndefined());
});

describe("client rate-limit buckets", () => {
  it.each([
    ["203.0.113.10", "203.0.113.10"],
    ["::ffff:203.0.113.10", "203.0.113.10"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8::/64"],
  ])("maps %s to %s", (address, bucket) =>
    expect(clientBucket(address)).toBe(bucket),
  );
  it("keeps distinct /64 networks apart", () =>
    expect(clientBucket("2001:db8:1:2::1")).not.toBe(
      clientBucket("2001:db8:1:3::1"),
    ));
  it.each([undefined, "", "unknown", "300.1.1.1", "2001:db8::g"])(
    "has no bucket for %s",
    (address) => expect(clientBucket(address)).toBeUndefined(),
  );
});

it("keeps every wrangler limiter period equal to the advertised Retry-After", async () => {
  const source = await readFile(
    new URL("../apps/gateway/wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const config: {
    ratelimits: Array<{ name: string; simple: { period: number } }>;
    workers_dev: boolean;
    preview_urls: boolean;
    d1_databases: Array<{ binding: string }>;
  } = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ""));
  expect(config.ratelimits.map(({ name }) => name).sort()).toEqual([
    "AGENT_LIMITER",
    "AUTH_LIMITER",
    "CLIENT_LIMITER",
    "TOOL_LIMITER",
  ]);
  for (const { simple } of config.ratelimits)
    expect(simple.period).toBe(RATE_LIMIT_PERIOD_SECONDS);
  expect(config).toMatchObject({ workers_dev: false, preview_urls: false });
  expect(config.d1_databases.map(({ binding }) => binding)).toEqual(["DB"]);
});
