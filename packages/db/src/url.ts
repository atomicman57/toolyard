import ipaddr from "ipaddr.js";

/** Lexical admission only; outbound transports must also check resolved addresses.
 * Mirrors `outboundUrl` in @toolyard/proxy exactly, so every stored URL is one the
 * transport will dial. tests/url-parity.test.ts asserts both over a single table.
 */
export function validServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      value.includes("#") ||
      (url.port && url.port !== "443")
    )
      return false;
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (ipaddr.isValid(host)) return ipaddr.process(host).range() === "unicast";
    return (
      host.includes(".") &&
      !/(^|\.)(localhost|lan|corp|local|internal|home\.arpa)$/.test(host)
    );
  } catch {
    return false;
  }
}
