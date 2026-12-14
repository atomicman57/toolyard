import { describe, expect, it } from "vitest";
import { validServerUrl } from "../packages/db/src/url";

describe("server URL admission", () => {
  it.each([
    "http://example.com",
    "https://example.com/#fragment",
    "https://example.com/#",
    "https://x.lan",
    "https://x.corp",
    "https://user:pass@example.com",
    "invalid",
    "https://localhost",
    "https://a.localhost",
    "https://a.local",
    "https://service.internal",
    "https://router.home.arpa",
    "https://127.1",
    "https://2130706433",
    "https://0x7f000001",
    "https://10.1.2.3",
    "https://172.16.1.1",
    "https://192.168.1.1",
    "https://169.254.169.254",
    "https://100.64.0.1",
    "https://0.0.0.0",
    "https://224.0.0.1",
    "https://[::1]",
    "https://[::]",
    "https://[fc00::1]",
    "https://[fe80::1]",
    "https://[::ffff:127.0.0.1]",
    "https://localhost.",
  ])("rejects %s", (value) => expect(validServerUrl(value)).toBe(false));
  it.each([
    "https://example.com/mcp",
    "https://8.8.8.8",
    "https://[2606:4700:4700::1111]",
  ])("accepts %s", (value) => expect(validServerUrl(value)).toBe(true));
});
