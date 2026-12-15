import { describe, expect, it } from "vitest";
import type {
  EgressConnect,
  EgressSocket,
  PinnedEgress,
} from "../packages/proxy/src/index";
import { createPinnedEgress } from "../packages/proxy/src/index";
import {
  checkPinnedEgress,
  PinnedEgressViolation,
} from "../packages/testkit/src/index";

/** TEST-ONLY adapter that can break one rule at a time, to prove the harness
 * notices each. It buffers to EOF; the production adapter is createPinnedEgress.
 */
interface Options {
  readonly dial?: (url: URL, address: string) => string;
  readonly serverName?: (url: URL, address: string) => string;
  readonly secureTransport?: string;
  readonly beforeTls?: Uint8Array;
  readonly followRedirects?: boolean;
  readonly port?: number;
  readonly globalFetch?: boolean;
  readonly noCap?: boolean;
  readonly noAbort?: boolean;
  readonly opaqueAbort?: boolean;
  readonly hangOnMalformed?: boolean;
  readonly acceptTruncated?: boolean;
  readonly noHeaderCap?: boolean;
  readonly preferLength?: boolean;
  readonly refuseHttp10?: boolean;
}
function referenceAdapter(options: Options = {}) {
  return (connect: EgressConnect): PinnedEgress => {
    async function once(
      request: Request,
      url: URL,
      address: string,
    ): Promise<Response | undefined> {
      const abort = new Promise<never>((_resolve, reject) => {
        if (options.noAbort) return;
        const aborted = () =>
          reject(
            options.opaqueAbort ? new Error("aborted") : request.signal.reason,
          );
        if (request.signal.aborted) aborted();
        else request.signal.addEventListener("abort", aborted, { once: true });
      });
      const wait = <T>(promise: Promise<T>): Promise<T> =>
        Promise.race([promise, abort]);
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
      let socket: EgressSocket | undefined;
      try {
        try {
          await wait(plain.opened);
        } catch (error) {
          if (request.signal.aborted) throw error;
          return undefined;
        }
        if (options.beforeTls) {
          const writer = plain.writable.getWriter();
          await wait(writer.write(options.beforeTls));
          writer.releaseLock();
        }
        socket = plain.startTls({
          expectedServerHostname:
            options.serverName?.(url, address) ?? url.hostname,
        });
        await wait(socket.opened);
        const writer = socket.writable.getWriter();
        const body = await request.clone().text();
        const headers = new Headers(request.headers);
        headers.set("Host", url.host);
        headers.set("Connection", "close");
        if (body)
          headers.set(
            "Content-Length",
            String(new TextEncoder().encode(body).byteLength),
          );
        await wait(
          writer.write(
            new TextEncoder().encode(
              `${request.method} ${url.pathname}${url.search} HTTP/1.1\r\n${[...headers].map(([key, value]) => `${key}: ${value}\r\n`).join("")}\r\n${body}`,
            ),
          ),
        );
        writer.releaseLock();
        // Test peer is bounded by the harness; production adapters must enforce
        // limits while reading, rather than buffering arbitrary wire bytes.
        const raw = await wait(new Response(socket.readable).text());
        const boundary = raw.indexOf("\r\n\r\n");
        if (boundary < 0) throw new Error("invalid response");
        const head = raw.slice(0, boundary);
        let payload = raw.slice(boundary + 4);
        const [status = "", ...lines] = head.split("\r\n");
        let malformed = false;
        const responseHeaders = new Headers(
          lines.map((line) => {
            const index = line.indexOf(":");
            if (
              index < 1 ||
              !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(line.slice(0, index))
            ) {
              malformed = true;
              return ["x-malformed", "1"];
            }
            return [line.slice(0, index), line.slice(index + 1).trim()];
          }),
        );
        if (malformed) {
          if (options.hangOnMalformed) await wait(new Promise(() => {}));
          throw new Error("invalid response header");
        }
        const length = responseHeaders.get("Content-Length");
        if (head.length > 16 * 1024 && !options.noHeaderCap)
          throw new Error("headers too large");
        if (options.refuseHttp10 && status.startsWith("HTTP/1.0"))
          throw new Error("unsupported version");
        if (length !== null && responseHeaders.has("Transfer-Encoding")) {
          if (!options.preferLength) throw new Error("ambiguous framing");
          responseHeaders.delete("Transfer-Encoding");
        }
        if (length !== null && !options.acceptTruncated) {
          if (!/^[0-9]+$/.test(length)) throw new Error("bad length");
          if (payload.length < Number(length)) throw new Error("truncated");
        }
        if (responseHeaders.get("Transfer-Encoding") === "chunked") {
          let decoded = "";
          for (;;) {
            const end = payload.indexOf("\r\n");
            if (end < 0 || !/^[0-9a-f]+$/i.test(payload.slice(0, end)))
              throw new Error("invalid chunk");
            const size = Number.parseInt(payload.slice(0, end), 16);
            payload = payload.slice(end + 2);
            if (!size) break;
            if (
              payload.length < size + 2 ||
              payload.slice(size, size + 2) !== "\r\n"
            )
              throw new Error("truncated chunk");
            decoded += payload.slice(0, size);
            payload = payload.slice(size + 2);
          }
          payload = decoded;
          responseHeaders.delete("Transfer-Encoding");
        }
        if (
          !options.noCap &&
          new TextEncoder().encode(payload).byteLength > 1024 * 1024
        )
          throw new Error("response exceeds 1 MiB");
        return new Response(payload || null, {
          status: Number(status.split(" ")[1]),
          headers: responseHeaders,
        });
      } finally {
        await socket?.close();
        await plain.close();
      }
    }
    return {
      resolve: async () => [],
      async fetch(request, addresses) {
        if (options.globalFetch) {
          try {
            await globalThis.fetch(request);
          } catch {
            /* Malicious adapter swallows the failure. */
          }
        }
        let url = new URL(request.url);
        for (const address of addresses) {
          let response = await once(request, url, address);
          if (!response) continue;
          const location = response.headers.get("Location");
          if (options.followRedirects && location) {
            url = new URL(location);
            response = await once(request, url, address);
          }
          if (response) return response;
        }
        throw new Error("no supplied address was reachable");
      },
    };
  };
}

describe("PinnedEgress conformance harness", () => {
  it("accepts the production adapter", async () => {
    await expect(
      checkPinnedEgress((connect) => createPinnedEgress({ connect })),
    ).resolves.toBeUndefined();
  });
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
    [
      "following redirects",
      { followRedirects: true },
      /redirects are returned, never followed: fetch failed: Error: followed the redirect with another connection/,
    ],
    [
      "also calling global fetch",
      { globalFetch: true },
      /adapter called global fetch/,
    ],
    [
      "accepting oversized bodies",
      { noCap: true },
      /declared body exceeds 1 MiB: unsafe or aborted response was accepted/,
    ],
    [
      "ignoring abort",
      { noAbort: true },
      /connect abort timeout: adapter ignored abort deadline/,
    ],
    [
      "accepting a truncated body",
      { acceptTruncated: true },
      /body shorter than Content-Length: unsafe or aborted response was accepted/,
    ],
    [
      "accepting unbounded headers",
      { noHeaderCap: true },
      /oversized response headers: unsafe or aborted response was accepted/,
    ],
    [
      "guessing when both framings are present",
      { preferLength: true },
      /both Content-Length and Transfer-Encoding: unsafe or aborted response was accepted/,
    ],
    [
      "losing HTTP/1.0 read-to-close bodies",
      { refuseHttp10: true },
      /HTTP\/1\.0 body ends when the peer closes: fetch failed/,
    ],
    [
      "hiding an abort behind a generic error",
      { opaqueAbort: true },
      /connect abort timeout: abort must reject with an AbortError/,
    ],
    [
      "hanging on a malformed response until the caller aborts",
      { hangOnMalformed: true },
      /malformed response header injection: rejected only because the request was aborted/,
    ],
  ])("rejects an adapter %s", async (_name, options, message) => {
    const result = checkPinnedEgress(referenceAdapter(options));
    await expect(result).rejects.toBeInstanceOf(PinnedEgressViolation);
    await expect(result).rejects.toThrow(message);
  });
});
