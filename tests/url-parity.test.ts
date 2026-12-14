import { describe, expect, it } from "vitest";
import { validServerUrl } from "../packages/db/src/url";
import { outboundUrl } from "../packages/proxy/src/index";

/** One table for both gates: storage admission (db) and outbound dialing (proxy)
 * must agree, or the registry can hold URLs that the transport refuses (or worse,
 * the reverse). Every row is checked against both.
 */
const admitted = [
  "https://example.com/mcp",
  "https://example.com:443/mcp",
  "https://example.com./mcp",
  "https://8.8.8.8",
  "https://[2606:4700:4700::1111]",
];
const refused = [
  "invalid",
  "http://example.com",
  "https://user:pass@example.com",
  "https://user@example.com",
  "https://example.com/#fragment",
  "https://example.com/#",
  "https://example.com:8443",
  "https://example.com:80",
  "https://localhost",
  "https://localhost.",
  "https://a.localhost",
  "https://a.local",
  "https://service.internal",
  "https://router.home.arpa",
  "https://x.lan",
  "https://x.corp",
  "https://intranet",
  "https://127.1",
  "https://2130706433",
  "https://0x7f000001",
  "https://10.1.2.3",
  "https://172.16.1.1",
  "https://192.168.1.1",
  "https://100.64.0.1",
  "https://0.0.0.0",
  "https://224.0.0.1",
  // Cloud metadata services.
  "https://169.254.169.254",
  "https://100.100.100.200",
  "https://[fd00:ec2::254]",
  "https://[::ffff:169.254.169.254]",
  "https://[::1]",
  "https://[::]",
  "https://[fc00::1]",
  "https://[fe80::1]",
  "https://[::ffff:127.0.0.1]",
  "https://[::ffff:10.0.0.1]",
];
const outbound = (value: string) => {
  try {
    outboundUrl(value);
    return true;
  } catch {
    return false;
  }
};

describe("db admission and proxy egress share one URL rule", () => {
  it.each(admitted)("both admit %s", (value) => {
    expect(validServerUrl(value)).toBe(true);
    expect(outbound(value)).toBe(true);
  });
  it.each(refused)("both refuse %s", (value) => {
    expect(validServerUrl(value)).toBe(false);
    expect(outbound(value)).toBe(false);
  });
});
