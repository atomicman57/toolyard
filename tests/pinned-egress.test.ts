import { describe, expect, it } from "vitest";
import type {
  EgressConnect,
  EgressSocket,
  PinnedEgress,
} from "../packages/proxy/src/index";
import {
  checkPinnedEgress,
  PinnedEgressViolation,
} from "../packages/testkit/src/index";

/** TEST-ONLY reference adapter: just enough HTTP/1.1 to prove the harness accepts
 * a conforming shape. GET only, one request per connection, reads to EOF. It is
 * not the production adapter tracked in docs/adr/0003 and is never composed.
 */
interface Options {
  readonly dial?: (url: URL, address: string) => string;
  readonly serverName?: (url: URL, address: string) => string;
  readonly secureTransport?: string;
  readonly beforeTls?: Uint8Array;
  readonly followRedirects?: boolean;
  readonly port?: number;
}
function referenceAdapter(options: Options = {}) {
  return (connect: EgressConnect): PinnedEgress => {
    async function once(
      url: URL,
      address: string,
    ): Promise<Response | undefined> {
      const plain = connect(
        {
          hostname: options.dial?.(url, address) ?? address,
          port: options.port ?? 443,
        },
        {
          secureTransport: (options.secureTransport ??
            "starttls") as "starttls",
          allowHalfOpen: false,
        },
      );
      try {
        await plain.opened;
      } catch {
        return undefined;
      }
      if (options.beforeTls) {
        const writer = plain.writable.getWriter();
        await writer.write(options.beforeTls);
        writer.releaseLock();
      }
      const socket: EgressSocket = plain.startTls({
        expectedServerHostname:
          options.serverName?.(url, address) ?? url.hostname,
      });
      const writer = socket.writable.getWriter();
      await writer.write(
        new TextEncoder().encode(
          `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`,
        ),
      );
      writer.releaseLock();
      const raw = await new Response(socket.readable).text();
      const [head = "", body = ""] = raw.split("\r\n\r\n");
      const [status = "", ...lines] = head.split("\r\n");
      const headers = new Headers(
        lines.map((line) => {
          const index = line.indexOf(":");
          return [line.slice(0, index), line.slice(index + 1).trim()];
        }),
      );
      return new Response(body || null, {
        status: Number(status.split(" ")[1]),
        headers,
      });
    }
    return {
      resolve: async () => [],
      async fetch(request, addresses) {
        let url = new URL(request.url);
        for (const address of addresses) {
          let response = await once(url, address);
          if (!response) continue;
          const location = response.headers.get("Location");
          if (options.followRedirects && location) {
            url = new URL(location);
            response = await once(url, address);
          }
          if (response) return response;
        }
        throw new Error("no supplied address was reachable");
      },
    };
  };
}

describe("PinnedEgress conformance harness", () => {
  it("accepts an adapter that pins addresses and names the TLS server", async () => {
    await expect(
      checkPinnedEgress(referenceAdapter()),
    ).resolves.toBeUndefined();
  });
  it.each<[string, Options, RegExp]>([
    [
      "re-resolving the hostname",
      { dial: (url) => url.hostname },
      /outside the supplied addresses/,
    ],
    [
      "sending the address as the TLS server name",
      { serverName: (_url, address) => address },
      /TLS server name/,
    ],
    ["skipping STARTTLS", { secureTransport: "on" }, /starttls/],
    ["dialing another port", { port: 8443 }, /port 8443/],
    [
      "leaking bytes before TLS",
      { beforeTls: new Uint8Array([1]) },
      /before the TLS upgrade/,
    ],
    ["following redirects", { followRedirects: true }, /redirect/],
  ])("rejects an adapter %s", async (_name, options, message) => {
    const result = checkPinnedEgress(referenceAdapter(options));
    await expect(result).rejects.toBeInstanceOf(PinnedEgressViolation);
    await expect(result).rejects.toThrow(message);
  });
});
