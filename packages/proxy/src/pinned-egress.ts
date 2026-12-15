import ipaddr from "ipaddr.js";
import type { EgressConnect, EgressSocket, PinnedEgress } from "./egress";
import { readResponse, serializeRequest } from "./http1";

export interface PinnedEgressOptions {
  /** `connect` from `cloudflare:sockets`, or an observed stand-in in tests. */
  readonly connect: EgressConnect;
  /** Reaches the DNS-over-HTTPS resolver only. Defaults to the global fetch. */
  readonly resolverFetch?: typeof fetch;
  /** Per address, for the TCP connection and again for the TLS handshake. */
  readonly connectTimeoutMs?: number;
}
/** Fixed, so no server's configuration can choose who answers for its name. */
export const RESOLVER_URL = "https://cloudflare-dns.com/dns-query";
const RECORD_TYPES = [
  ["A", 1],
  ["AAAA", 28],
] as const;
const MAX_ADDRESSES = 16;
const MAX_DNS_BYTES = 64 * 1024;
const RESOLVE_TIMEOUT_MS = 5000;

/** An `AbortError`-shaped rejection when `signal` aborts first. Removes its
 * listener either way, so long-lived signals don't collect them.
 */
async function raceAbort<T>(
  signal: AbortSignal,
  operation: Promise<T>,
): Promise<T> {
  // An operation abandoned by an abort may still fail later.
  operation.catch(() => {});
  signal.throwIfAborted();
  let onAbort = () => {};
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
/** Like raceAbort, but a slow peer fails with an ordinary error, so the caller can
 * tell "this address is dead" from "the request was cancelled".
 */
async function within<T>(
  signal: AbortSignal,
  milliseconds: number,
  operation: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await raceAbort(
      signal,
      Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Connection timed out")),
            milliseconds,
          );
        }),
      ]),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Both address families on every call, with no cache: a changed answer is seen by
 * the next request. Any failed or malformed answer fails the lookup, because a
 * partial address set would hide a private address behind a public one.
 */
async function resolveHost(
  hostname: string,
  resolverFetch: typeof fetch,
): Promise<string[]> {
  const answers = await Promise.all(
    RECORD_TYPES.map(async ([name, type]) => {
      const url = new URL(RESOLVER_URL);
      url.searchParams.set("name", hostname);
      url.searchParams.set("type", name);
      const response = await resolverFetch(url, {
        headers: { Accept: "application/dns-json" },
        redirect: "manual",
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      });
      const body = await response.text();
      if (response.status !== 200 || body.length > MAX_DNS_BYTES)
        throw new Error("Resolver unavailable");
      const result = JSON.parse(body) as {
        Status?: unknown;
        TC?: unknown;
        Answer?: Array<{ type?: unknown; data?: unknown }>;
      };
      if (result.Status !== 0 || result.TC === true)
        throw new Error("Resolution failed");
      // CNAME records on the way to the address are expected and skipped.
      return (result.Answer ?? [])
        .filter((record) => record.type === type)
        .map((record) => String(record.data));
    }),
  );
  const addresses = [...new Set(answers.flat())];
  if (
    addresses.length > MAX_ADDRESSES ||
    !addresses.every(
      (address) =>
        ipaddr.isValid(address) && ipaddr.parse(address).toString() === address,
    )
  )
    throw new Error("Resolution failed");
  return addresses;
}

/** The deployment adapter from docs/adr/0003-pinned-egress-adapter.md: dials only
 * the supplied addresses on port 443, verifies TLS for the URL's hostname, and
 * sends one request per connection. Passes `checkPinnedEgress` in @toolyard/testkit.
 */
export function createPinnedEgress(options: PinnedEgressOptions): PinnedEgress {
  const timeout = options.connectTimeoutMs ?? 5000;
  const closeQuietly = (socket: EgressSocket) => {
    socket.close().catch(() => {});
  };
  /** A verified TLS socket, or undefined if the TCP connection wasn't made. */
  async function dial(
    address: string,
    serverName: string,
    signal: AbortSignal,
  ): Promise<EgressSocket | undefined> {
    let plain: EgressSocket | undefined;
    try {
      plain = options.connect(
        {
          hostname: address.includes(":") ? `[${address}]` : address,
          port: 443,
        },
        { secureTransport: "starttls", allowHalfOpen: false },
      );
      await within(signal, timeout, plain.opened);
    } catch {
      if (plain) closeQuietly(plain);
      signal.throwIfAborted();
      return undefined;
    }
    // From here a failure is final. The address answered, so a bad certificate is
    // a finding about this destination, not a reason to try elsewhere.
    const secure = plain.startTls({ expectedServerHostname: serverName });
    try {
      await within(signal, timeout, secure.opened);
      return secure;
    } catch (error) {
      closeQuietly(secure);
      throw error;
    }
  }
  return {
    resolve: (hostname) =>
      // Called unbound: the runtime's fetch refuses any other receiver.
      resolveHost(
        hostname,
        options.resolverFetch ?? ((input, init) => fetch(input, init)),
      ),
    async fetch(request, addresses) {
      const { signal } = request;
      const url = new URL(request.url);
      const body = new Uint8Array(await request.arrayBuffer());
      const message = serializeRequest(request, url, body);
      let socket: EgressSocket | undefined;
      for (const address of addresses) {
        socket = await dial(
          address,
          url.hostname.replace(/^\[|\]$/g, ""),
          signal,
        );
        if (socket) break;
      }
      if (!socket) throw new Error("No supplied address was reachable");
      const connection = socket;
      // Frees the connection even if nobody is reading the body when this happens;
      // the next read then reports the abort.
      const onAbort = () => closeQuietly(connection);
      signal.addEventListener("abort", onAbort, { once: true });
      const reader = connection.readable.getReader();
      const writer = connection.writable.getWriter();
      // A peer may answer and close before reading the whole request. The response
      // decides the outcome, so a failed write alone is not an error.
      writer.write(message).catch(() => {});
      return readResponse(
        request.method,
        async () => {
          const chunk = await raceAbort(signal, reader.read());
          return chunk.done ? undefined : chunk.value;
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          reader.cancel().catch(() => {});
          closeQuietly(connection);
        },
      );
    },
  };
}
