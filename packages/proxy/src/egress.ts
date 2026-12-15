import ipaddr from "ipaddr.js";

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
/** Deployment adapter MUST connect only to supplied addresses, preserving TLS SNI
 * and certificate validation for the URL hostname. It must not re-resolve DNS,
 * follow redirects, or pool connections beyond the supplied address set.
 * A generic fetch plus a preliminary DNS lookup does not meet this contract.
 * See docs/adr/0003-pinned-egress-adapter.md; adapters must pass
 * `checkPinnedEgress` from @toolyard/testkit before they are composed.
 */
export interface PinnedEgress {
  resolve(hostname: string): Promise<readonly string[]>;
  fetch(request: Request, addresses: readonly string[]): Promise<Response>;
}
/** Structural subset of a `cloudflare:sockets` socket that an adapter may use. */
export interface EgressSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  close(): Promise<void>;
  startTls(options: { expectedServerHostname: string }): EgressSocket;
}
/** Structural subset of `connect()` from `cloudflare:sockets`. Adapters receive it
 * injected, so the testkit harness can observe every address and TLS name used.
 * `starttls` is the only accepted mode: it is how the adapter names the TLS server
 * (SNI and certificate hostname) while dialing a pinned IP address.
 */
export type EgressConnect = (
  address: { hostname: string; port: number },
  options: { secureTransport: "starttls"; allowHalfOpen: boolean },
) => EgressSocket;
/** Re-resolve every request, including SDK retries/negotiation; reject all redirects.
 * No runtime adapter is supplied until its address-pinning behavior is verified.
 */
export function guardedFetch(egress: PinnedEgress): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = outboundUrl(request.url);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = ipaddr.isValid(host)
      ? [host]
      : await egress.resolve(host);
    if (!addresses.length || !addresses.every(publicAddress))
      throw new Error("Unsafe resolution");
    const response = await egress.fetch(
      new Request(request, { redirect: "manual" }),
      Object.freeze([...addresses]),
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error("Redirect denied");
    }
    return response;
  };
}
