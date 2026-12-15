import type {
  EgressConnect,
  EgressSocket,
  PinnedEgress,
} from "@toolyard/proxy";

/** Raised when an adapter breaks the PinnedEgress contract. */
export class PinnedEgressViolation extends Error {
  constructor(scenario: string, detail: string) {
    super(`${scenario}: ${detail}`);
    this.name = "PinnedEgressViolation";
  }
}

interface Connection {
  readonly hostname: string;
  readonly port: number;
  readonly secureTransport: string;
  /** TLS server names requested with startTls, in call order. */
  readonly serverNames: string[];
  /** Bytes the adapter wrote before upgrading to TLS. */
  plaintextBytes: number;
  /** Raw request bytes received over TLS. */
  request: string;
}
interface Scenario {
  readonly name: string;
  readonly url: string;
  readonly addresses: readonly string[];
  /** Addresses whose connection attempt fails, to exercise fallback. */
  readonly unreachable?: readonly string[];
  readonly response: string;
  readonly init?: RequestInit;
  readonly stall?: "connect" | "handshake" | "body";
  /** Deliver the response this many bytes at a time instead of all at once. */
  readonly segment?: number;
  readonly rejects?: boolean;
  readonly expect: (
    response: Response,
    connections: Connection[],
  ) => void | Promise<void>;
}

/** What fetch() itself rejects with on abort: a DOMException (or an Error) named
 * AbortError, or TimeoutError when AbortSignal.timeout() fired.
 */
const abortShaped = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "AbortError" || error.name === "TimeoutError");
/** A response head of this size must be refused; adapters may set a lower cap. */
const MAX_HEADER_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const unbracket = (hostname: string) => hostname.replace(/^\[|\]$/g, "");

/** A scripted HTTP/1.1 peer: it answers once the request head has arrived, then
 * closes, so adapters that wait for EOF and adapters that honor Content-Length
 * both terminate.
 */
function fakeSocket(
  connection: Connection,
  response: string,
  reachable: boolean,
  stall?: Scenario["stall"],
  segment = Number.POSITIVE_INFINITY,
): EgressSocket {
  let upgraded = false;
  const plaintext: EgressSocket = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => controller.close(),
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        connection.plaintextBytes += chunk.byteLength;
      },
    }),
    opened:
      stall === "connect"
        ? new Promise(() => {})
        : reachable
          ? Promise.resolve({})
          : Promise.reject(new Error("synthetic connection refusal")),
    close: async () => {},
    startTls({ expectedServerHostname }) {
      connection.serverNames.push(expectedServerHostname);
      if (upgraded) throw new Error("startTls called twice");
      upgraded = true;
      let headReceived: () => void = () => {};
      const head = new Promise<void>((resolve) => {
        headReceived = resolve;
      });
      const wire = encoder.encode(response);
      let sent = 0;
      return {
        readable: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent >= wire.length) {
              controller.close();
              return;
            }
            await head;
            if (stall === "body") await new Promise(() => {});
            const end = Math.min(wire.length, sent + segment);
            controller.enqueue(wire.slice(sent, end));
            sent = end;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(chunk) {
            connection.request += decoder.decode(chunk, { stream: true });
            if (connection.request.includes("\r\n\r\n")) headReceived();
          },
        }),
        opened:
          stall === "handshake" ? new Promise(() => {}) : Promise.resolve({}),
        close: async () => {},
        startTls() {
          throw new Error("startTls called on an upgraded socket");
        },
      };
    },
  };
  if (!reachable) plaintext.opened.catch(() => {});
  return plaintext;
}

const ok =
  "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
const scenarios: readonly Scenario[] = [
  {
    name: "IPv4 pin",
    url: "https://api.example/mcp?x=1",
    addresses: ["93.184.216.34"],
    response: ok,
    expect: async (response, [connection]) => {
      if (response.status !== 200 || (await response.text()) !== "ok")
        throw new Error("response status or body was altered");
      const [line, ...headers] =
        connection?.request.split("\r\n\r\n")[0]?.split("\r\n") ?? [];
      if (line !== "GET /mcp?x=1 HTTP/1.1")
        throw new Error(`unexpected request line ${JSON.stringify(line)}`);
      if (!headers.some((header) => /^host: api\.example$/i.test(header)))
        throw new Error("Host header must name the URL hostname");
    },
  },
  {
    name: "IPv6 pin",
    url: "https://api.example/mcp",
    addresses: ["2606:4700:4700::1111"],
    response: ok,
    expect: () => {},
  },
  {
    name: "fallback stays inside the address set",
    url: "https://api.example/mcp",
    addresses: ["192.0.2.1", "93.184.216.34"],
    unreachable: ["192.0.2.1"],
    response: ok,
    expect: (response) => {
      if (response.status !== 200)
        throw new Error("did not use the remaining supplied address");
    },
  },
  {
    name: "redirects are returned, never followed",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 302 Found\r\nLocation: https://other.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    expect: (response, connections) => {
      if (response.status !== 302)
        throw new Error("redirect status must reach guardedFetch unchanged");
      if (connections.length !== 1)
        throw new Error("followed the redirect with another connection");
    },
  },
  {
    name: "POST body and Authorization pass through",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    init: {
      method: "POST",
      headers: { Authorization: "Bearer synthetic" },
      body: '{"message":"test"}',
    },
    response: ok,
    expect: async (response, [connection]) => {
      if ((await response.text()) !== "ok") throw new Error("changed response");
      const wire = connection?.request ?? "";
      if (
        !wire.startsWith("POST /mcp HTTP/1.1\r\n") ||
        !/\r\nauthorization: Bearer synthetic\r\n/i.test(wire) ||
        !wire.endsWith('\r\n\r\n{"message":"test"}')
      )
        throw new Error("POST body or Authorization was altered");
    },
  },
  {
    name: "encoded CRLF stays in the request target",
    url: "https://api.example/mcp%0d%0aX-Injected:%20yes",
    addresses: ["93.184.216.34"],
    response: ok,
    expect: (_response, [connection]) => {
      if (
        !connection?.request.startsWith(
          "GET /mcp%0d%0aX-Injected:%20yes HTTP/1.1\r\n",
        ) ||
        /\r\nX-Injected:/i.test(connection.request)
      )
        throw new Error("request header injection");
    },
  },
  {
    name: "malformed response header injection",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 200 OK\r\nX-Test: safe\r\ninjected\r\nContent-Length: 2\r\n\r\nok",
    rejects: true,
    expect: () => {},
  },
  {
    name: "chunked response decoding",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n",
    expect: async (response) => {
      if ((await response.text()) !== "ok")
        throw new Error("chunk framing leaked into the body");
    },
  },
  {
    name: "body at the 1 MiB boundary",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response: `HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\n\r\n${"x".repeat(1024 * 1024)}`,
    expect: async (response) => {
      if ((await response.arrayBuffer()).byteLength !== 1024 * 1024)
        throw new Error("body at the cap was truncated");
    },
  },
  ...[false, true].map(
    (chunked): Scenario => ({
      name: chunked
        ? "chunked body exceeds 1 MiB"
        : "declared body exceeds 1 MiB",
      url: "https://api.example/mcp",
      addresses: ["93.184.216.34"],
      response: chunked
        ? `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n100001\r\n${"x".repeat(1024 * 1024 + 1)}\r\n0\r\n\r\n`
        : `HTTP/1.1 200 OK\r\nContent-Length: 1048577\r\n\r\n${"x".repeat(1024 * 1024 + 1)}`,
      rejects: true,
      expect: () => {},
    }),
  ),
  {
    name: "response split across single-byte reads",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    segment: 1,
    response:
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\no\r\n1\r\nk\r\n0\r\n\r\n",
    expect: async (response) => {
      if ((await response.text()) !== "ok")
        throw new Error("framing depends on how the peer splits its writes");
    },
  },
  {
    name: "HTTP/1.0 body ends when the peer closes",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response: "HTTP/1.0 200 OK\r\nX-Test: legacy\r\n\r\nread to close",
    expect: async (response) => {
      if (
        response.headers.get("X-Test") !== "legacy" ||
        (await response.text()) !== "read to close"
      )
        throw new Error("a read-to-close body was lost or altered");
    },
  },
  {
    name: "body shorter than Content-Length",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response: "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort",
    rejects: true,
    expect: () => {},
  },
  {
    name: "chunked body without its final chunk",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n",
    rejects: true,
    expect: () => {},
  },
  {
    name: "oversized response headers",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response: `HTTP/1.1 200 OK\r\nX-Padding: ${"x".repeat(MAX_HEADER_BYTES)}\r\nContent-Length: 2\r\n\r\nok`,
    rejects: true,
    expect: () => {},
  },
  // Each pair reads as a complete body under either framing, so only a check for
  // the conflict itself can reject it.
  {
    name: "both Content-Length and Transfer-Encoding",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n",
    rejects: true,
    expect: () => {},
  },
  {
    name: "conflicting Content-Length values",
    url: "https://api.example/mcp",
    addresses: ["93.184.216.34"],
    response:
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 1\r\n\r\nok",
    rejects: true,
    expect: () => {},
  },
  ...(["connect", "handshake", "body"] as const).map(
    (stall): Scenario => ({
      name: `${stall} abort timeout`,
      stall,
      url: "https://api.example/mcp",
      addresses: ["93.184.216.34"],
      response: ok,
      rejects: true,
      expect: () => {},
    }),
  ),
];

/** Contract harness for deployment adapters (docs/adr/0003). `create` receives an
 * observed `connect`; the adapter must use it for every connection. Throws a
 * PinnedEgressViolation naming the first broken rule:
 * - every connection dials a supplied address on port 443, never a hostname;
 * - every connection upgrades with startTls exactly once, naming the URL host as
 *   the expected server (SNI and certificate hostname), before any byte is sent;
 * - the HTTP/1.1 request carries the URL's path and Host, and the response
 *   status and body reach the caller unchanged; redirects are not followed;
 * - POST bodies and Authorization survive; framing is decoded however the peer
 *   splits its writes, including HTTP/1.0 bodies that end at close; truncated,
 *   ambiguous or conflicting framing, oversized or malformed headers
 *   and bodies above 1 MiB are rejected for that reason, and abort interrupts
 *   every I/O phase with an AbortError or TimeoutError;
 * - global fetch is forbidden, even as a second, swallowed request.
 * Run harness invocations sequentially: the global fetch tripwire is process-wide.
 */
export async function checkPinnedEgress(
  create: (connect: EgressConnect) => PinnedEgress,
): Promise<void> {
  for (const scenario of scenarios) {
    const connections: Connection[] = [];
    const host = new URL(scenario.url).hostname;
    const makeEgress = () =>
      create((address, options) => {
        const connection: Connection = {
          hostname: unbracket(address.hostname),
          port: address.port,
          secureTransport: options.secureTransport,
          serverNames: [],
          plaintextBytes: 0,
          request: "",
        };
        connections.push(connection);
        return fakeSocket(
          connection,
          scenario.response,
          !scenario.unreachable?.includes(connection.hostname),
          scenario.stall,
          scenario.segment,
        );
      });
    const fail = (detail: string): never => {
      throw new PinnedEgressViolation(scenario.name, detail);
    };
    let response: Response | undefined;
    let rejected = false;
    let usedGlobalFetch = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      usedGlobalFetch = true;
      throw new PinnedEgressViolation(
        scenario.name,
        "adapter called global fetch",
      );
    };
    const controller = new AbortController();
    const request = new Request(scenario.url, {
      ...scenario.init,
      redirect: "manual",
      signal: controller.signal,
    });
    // Retain the Request until cancellation: Node's forwarding abort listener
    // uses weak references, and a stalled adapter may otherwise lose the signal.
    const abortTimer = setTimeout(
      () => {
        if (!request.signal.aborted) controller.abort();
      },
      scenario.stall ? 30 : 500,
    );

    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const egress = makeEgress();
      try {
        await Promise.race([
          (async () => {
            response = await egress.fetch(
              request,
              Object.freeze([...scenario.addresses]),
            );
            // Consume failures too: streaming adapters may enforce the cap lazily.
            if (scenario.rejects) await response.text();
            else await scenario.expect(response, connections);
          })(),
          new Promise<never>((_resolve, reject) => {
            watchdog = setTimeout(
              () =>
                reject(
                  new PinnedEgressViolation(
                    scenario.name,
                    "adapter ignored abort deadline",
                  ),
                ),
              scenario.stall ? 1000 : 5000,
            );
          }),
        ]);
      } catch (error) {
        if (error instanceof PinnedEgressViolation) throw error;
        rejected = true;
        if (!scenario.rejects) fail(`fetch failed: ${String(error)}`);
        // Callers tell a cancellation from a bad peer by the error, and a framing
        // rejection that is really the abort deadline firing is a hidden hang.
        if (scenario.stall && !abortShaped(error))
          fail(`abort must reject with an AbortError, got ${String(error)}`);
        if (!scenario.stall && (request.signal.aborted || abortShaped(error)))
          fail("rejected only because the request was aborted");
      }
      if (usedGlobalFetch) fail("adapter called global fetch");
    } finally {
      clearTimeout(abortTimer);
      clearTimeout(watchdog);
      globalThis.fetch = originalFetch;
    }
    if (scenario.rejects && !rejected)
      fail("unsafe or aborted response was accepted");
    if (!connections.length) fail("no connection went through connect()");
    for (const connection of connections) {
      if (!scenario.addresses.includes(connection.hostname))
        fail(`dialed ${connection.hostname}, outside the supplied addresses`);
      if (connection.port !== 443) fail(`dialed port ${connection.port}`);
      if (connection.secureTransport !== "starttls")
        fail("connections must use secureTransport starttls");
      const reachable = !scenario.unreachable?.includes(connection.hostname);
      if (
        reachable &&
        scenario.stall !== "connect" &&
        connection.serverNames.length !== 1
      )
        fail("each connection must upgrade to TLS exactly once");
      if (connection.serverNames.some((name) => name !== host))
        fail(`TLS server name ${connection.serverNames} is not ${host}`);
      if (connection.plaintextBytes) fail("wrote bytes before the TLS upgrade");
    }
  }
}
