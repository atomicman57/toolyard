import ipaddr from "ipaddr.js";

/** Lexical admission only; outbound transports must also check resolved addresses. */
export function validServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      value.includes("#")
    )
      return false;
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (ipaddr.isValid(host)) {
      const address = ipaddr.process(host);
      return address.range() === "unicast";
    }
    return (
      host.includes(".") &&
      !/(^|\.)(localhost|lan|corp|local|internal|home\.arpa)$/.test(host)
    );
  } catch {
    return false;
  }
}
