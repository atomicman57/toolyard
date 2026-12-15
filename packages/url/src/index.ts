import ipaddr from "ipaddr.js";

/** Shared lexical URL admission. DNS and dial-time checks remain mandatory.
 * Refuse trailing-dot hosts so DNS, Host, TLS and origin checks use one spelling.
 */
export function publicAddress(value: string): boolean {
  try {
    return ipaddr.process(value).range() === "unicast";
  } catch {
    return false;
  }
}
export function outboundUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.hostname.endsWith(".") ||
    url.username ||
    url.password ||
    url.hash ||
    value.includes("#") ||
    (url.port && url.port !== "443") ||
    (!ipaddr.isValid(host) && !host.includes(".")) ||
    /(^|\.)(localhost|lan|corp|local|internal|home\.arpa)$/.test(host) ||
    (ipaddr.isValid(host) && !publicAddress(host))
  )
    throw new Error("Unsafe destination");
  return url;
}
