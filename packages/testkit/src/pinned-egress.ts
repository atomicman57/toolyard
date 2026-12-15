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
  readonly expect: (
    response: Response,
    connections: Connection[],
  ) => void | Promise<void>;
}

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
    opened: reachable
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
      let sent = false;
      return {
        readable: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            await head;
            sent = true;
            controller.enqueue(encoder.encode(response));
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(chunk) {
            connection.request += decoder.decode(chunk, { stream: true });
            if (connection.request.includes("\r\n\r\n")) headReceived();
          },
        }),
        opened: Promise.resolve({}),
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
];

/** Contract harness for deployment adapters (docs/adr/0003). `create` receives an
 * observed `connect`; the adapter must use it for every connection. Throws a
 * PinnedEgressViolation naming the first broken rule:
 * - every connection dials a supplied address on port 443, never a hostname;
 * - every connection upgrades with startTls exactly once, naming the URL host as
 *   the expected server (SNI and certificate hostname), before any byte is sent;
 * - the HTTP/1.1 request carries the URL's path and Host, and the response
 *   status and body reach the caller unchanged; redirects are not followed.
 */
export async function checkPinnedEgress(
  create: (connect: EgressConnect) => PinnedEgress,
): Promise<void> {
  for (const scenario of scenarios) {
    const connections: Connection[] = [];
    const host = new URL(scenario.url).hostname;
    const egress = create((address, options) => {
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
      );
    });
    const fail = (detail: string): never => {
      throw new PinnedEgressViolation(scenario.name, detail);
    };
    let response: Response;
    try {
      response = await egress.fetch(
        new Request(scenario.url, { redirect: "manual" }),
        Object.freeze([...scenario.addresses]),
      );
    } catch (error) {
      if (error instanceof PinnedEgressViolation) throw error;
      return fail(`fetch failed: ${String(error)}`);
    }
    if (!connections.length) fail("no connection went through connect()");
    for (const connection of connections) {
      if (!scenario.addresses.includes(connection.hostname))
        fail(`dialed ${connection.hostname}, outside the supplied addresses`);
      if (connection.port !== 443) fail(`dialed port ${connection.port}`);
      if (connection.secureTransport !== "starttls")
        fail("connections must use secureTransport starttls");
      const reachable = !scenario.unreachable?.includes(connection.hostname);
      if (reachable && connection.serverNames.length !== 1)
        fail("each connection must upgrade to TLS exactly once");
      if (connection.serverNames.some((name) => name !== host))
        fail(`TLS server name ${connection.serverNames} is not ${host}`);
      if (connection.plaintextBytes) fail("wrote bytes before the TLS upgrade");
    }
    try {
      await scenario.expect(response, connections);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
}
