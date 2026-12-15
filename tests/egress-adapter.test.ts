import { describe, expect, it, vi } from "vitest";
import type { EgressConnect } from "../packages/proxy/src/index";
import {
  createPinnedEgress,
  guardedFetch,
  HttpFramingError,
  RESOLVER_URL,
} from "../packages/proxy/src/index";

interface Peer {
  /** Sent in order; the peer closes after the last one unless `open` is set. */
  readonly wire?: readonly string[];
  readonly open?: boolean;
  readonly opened?: Promise<unknown>;
  readonly tlsOpened?: Promise<unknown>;
}
/** A scripted connection that records what the adapter did with it. */
function network(peer: (address: string) => Peer) {
  const dialed: string[] = [];
  const serverNames: string[] = [];
  const closed: string[] = [];
  let sent = "";
  const connect: EgressConnect = ({ hostname }) => {
    dialed.push(hostname);
    const script = peer(hostname);
    const chunks = [...(script.wire ?? [])];
    const opened = script.opened ?? Promise.resolve({});
    opened.catch(() => {});
    const close = async () => {
      closed.push(hostname);
    };
    return {
      opened,
      readable: new ReadableStream(),
      writable: new WritableStream(),
      close,
      startTls: ({ expectedServerHostname }) => {
        serverNames.push(expectedServerHostname);
        return {
          opened: script.tlsOpened ?? Promise.resolve({}),
          close,
          startTls: () => {
            throw new Error("already TLS");
          },
          writable: new WritableStream({
            write: (chunk: Uint8Array) => {
              sent += new TextDecoder("latin1").decode(chunk);
            },
          }),
          readable: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                const next = chunks.shift();
                if (next !== undefined)
                  controller.enqueue(
                    Uint8Array.from(next, (char) => char.charCodeAt(0)),
                  );
                else if (!script.open) controller.close();
                else return new Promise(() => {});
                return undefined;
              },
            },
            { highWaterMark: 0 },
          ),
        };
      },
    };
  };
  return { connect, dialed, closed, serverNames, sent: () => sent };
}
const answer = async (wire: string | string[], init?: RequestInit) => {
  const net = network(() => ({
    wire: typeof wire === "string" ? [wire] : wire,
  }));
  const response = await createPinnedEgress(net).fetch(
    new Request("https://api.example/mcp", init),
    ["93.184.216.34"],
  );
  return { response, net };
};
const head = (...lines: string[]) => `HTTP/1.1 ${lines.join("\r\n")}\r\n\r\n`;

describe("HTTP/1.1 responses", () => {
  it.each<[string, string, number, string]>([
    ["Content-Length", `${head("200 OK", "Content-Length: 2")}ok`, 200, "ok"],
    ["an empty body", head("200 OK", "Content-Length: 0"), 200, ""],
    ["no reason phrase", `${head("404 ", "content-length:2")}no`, 404, "no"],
    ["a missing reason", `${head("404", "Content-Length: 2")}no`, 404, "no"],
    [
      "chunk extensions, uppercase sizes and trailers",
      `${head("200 OK", "Transfer-Encoding: Chunked")}A;x=1\r\n0123456789\r\n0\r\nX-Trailer: 1\r\n\r\n`,
      200,
      "0123456789",
    ],
    [
      "an interim response",
      `${head("103 Early Hints", "Link: </x>")}${head("200 OK", "Content-Length: 2")}ok`,
      200,
      "ok",
    ],
    ["no declared length", `${head("200 OK")}until close`, 200, "until close"],
    ["204 without a body", head("204 No Content"), 204, ""],
    [
      "bytes after the body",
      `${head("200 OK", "Content-Length: 2")}okHTTP/1.1 200`,
      200,
      "ok",
    ],
  ])("reads %s", async (_case, wire, status, body) => {
    const { response, net } = await answer(wire);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(body);
    expect(net.closed).toHaveLength(1);
  });
  it.each<[string, string]>([
    ["an empty reply", ""],
    ["a partial head", "HTTP/1.1 200 OK\r\nContent-Le"],
    ["another protocol", "SSH-2.0-synthetic\r\n\r\n"],
    ["HTTP/2", "HTTP/2 200 OK\r\n\r\n"],
    ["status 600", head("600 No")],
    ["bare LF line endings", "HTTP/1.1 200 OK\nContent-Length: 2\n\nok"],
    ["a folded header", head("200 OK", "X-A: 1", " folded")],
    ["a space before the colon", head("200 OK", "X-A : 1")],
    ["a header without a name", head("200 OK", ": 1")],
    ["NUL in a header", head("200 OK", "X-A: \0")],
    ["a negative length", head("200 OK", "Content-Length: -1")],
    ["a signed length", head("200 OK", "Content-Length: +2")],
    [
      "a repeated length",
      `${head("200 OK", "Content-Length: 2", "Content-Length: 2")}ok`,
    ],
    ["a length above 1 MiB", head("200 OK", "Content-Length: 1048577")],
    [
      "an unknown transfer coding",
      head("200 OK", "Transfer-Encoding: gzip, chunked"),
    ],
    [
      "chunked over HTTP/1.0",
      "HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    ],
    [
      "a compressed body",
      `${head("200 OK", "Content-Encoding: gzip", "Content-Length: 2")}ok`,
    ],
    ["a protocol upgrade", head("101 Switching Protocols", "Upgrade: x")],
    ["endless interim responses", head("100 Continue").repeat(6)],
    [
      "many small headers",
      head(
        "200 OK",
        ...Array.from({ length: 2000 }, (_, i) => `X-${i}: 12345`),
      ),
    ],
  ])("refuses %s before returning a response", async (_case, wire) => {
    await expect(answer(wire)).rejects.toBeInstanceOf(HttpFramingError);
  });
  it.each<[string, string]>([
    ["a body cut short", `${head("200 OK", "Content-Length: 3")}ok`],
    [
      "a chunk cut short",
      `${head("200 OK", "Transfer-Encoding: chunked")}5\r\nok`,
    ],
    [
      "a missing final chunk",
      `${head("200 OK", "Transfer-Encoding: chunked")}2\r\nok\r\n`,
    ],
    [
      "a bad chunk size",
      `${head("200 OK", "Transfer-Encoding: chunked")}0x2\r\nok\r\n0\r\n\r\n`,
    ],
    [
      "a chunk longer than its size",
      `${head("200 OK", "Transfer-Encoding: chunked")}1\r\nok\r\n0\r\n\r\n`,
    ],
    [
      "an endless chunk line",
      `${head("200 OK", "Transfer-Encoding: chunked")}1;${"x".repeat(2000)}\r\no\r\n0\r\n\r\n`,
    ],
    [
      "oversized trailers",
      `${head("200 OK", "Transfer-Encoding: chunked")}0\r\nX: ${"x".repeat(20_000)}\r\n\r\n`,
    ],
    [
      "an undeclared body above 1 MiB",
      `${head("200 OK")}${"x".repeat(1024 * 1024 + 1)}`,
    ],
  ])("errors the body for %s", async (_case, wire) => {
    const { response, net } = await answer(wire);
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toBeInstanceOf(HttpFramingError);
    expect(net.closed).toHaveLength(1);
  });
  it("streams server-sent events as they arrive", async () => {
    const net = network(() => ({
      wire: [
        head(
          "200 OK",
          "Content-Type: text/event-stream",
          "Transfer-Encoding: chunked",
        ),
        "9\r\ndata: 1\n\n\r\n",
        "9\r\ndata: 2\n\n\r\n",
      ],
      open: true,
    }));
    const response = await createPinnedEgress(net).fetch(
      new Request("https://api.example/mcp"),
      ["93.184.216.34"],
    );
    const reader = response.body?.getReader();
    const read = async () =>
      new TextDecoder().decode((await reader?.read())?.value);
    // The peer never finishes, so only streaming can deliver these.
    expect(await read()).toBe("data: 1\n\n");
    expect(await read()).toBe("data: 2\n\n");
    await reader?.cancel();
    expect(net.closed).toHaveLength(1);
  });
  it("drops connection-level headers and keeps repeated ones", async () => {
    const { response } = await answer(
      head(
        "200 OK",
        "Content-Length: 0",
        "Connection: close",
        "Keep-Alive: 5",
        "X-A: 1",
        "X-A: 2",
        "X-Latin: caf\xe9",
      ),
    );
    expect(response.headers.has("Connection")).toBe(false);
    expect(response.headers.has("Keep-Alive")).toBe(false);
    expect(response.headers.get("X-A")).toBe("1, 2");
    expect(response.headers.get("X-Latin")).toBe("caf\xe9");
  });
});

describe("HTTP/1.1 requests", () => {
  it("sends one framed, uncompressed request and no hop-by-hop headers", async () => {
    const { net } = await answer(head("202 Accepted", "Content-Length: 0"), {
      method: "POST",
      headers: { TE: "trailers", "Accept-Encoding": "gzip", "X-Keep": "1" },
      body: "é",
    });
    const [request = "", body] = net.sent().split("\r\n\r\n");
    expect(request.split("\r\n").slice(0, 4)).toEqual([
      "POST /mcp HTTP/1.1",
      "Host: api.example",
      "Connection: close",
      "Content-Length: 2",
    ]);
    expect(request).toMatch(/\r\naccept-encoding: identity(\r\n|$)/i);
    expect(request).toMatch(/\r\nx-keep: 1(\r\n|$)/i);
    expect(request).not.toMatch(/\r\nte:/i);
    expect(body).toBe("\xc3\xa9");
  });
});

describe("connections", () => {
  const ok = { wire: [`${head("200 OK", "Content-Length: 2")}ok`] };
  const refused = { opened: Promise.reject(new Error("synthetic refusal")) };
  refused.opened.catch(() => {});
  it("tries the next address after a refusal or a connection timeout", async () => {
    const net = network((address) =>
      address === "192.0.2.1"
        ? refused
        : address === "192.0.2.2"
          ? { opened: new Promise(() => {}) }
          : ok,
    );
    const response = await createPinnedEgress({
      ...net,
      connectTimeoutMs: 20,
    }).fetch(new Request("https://api.example/"), [
      "192.0.2.1",
      "192.0.2.2",
      "2606:4700:4700::1111",
    ]);
    expect(await response.text()).toBe("ok");
    expect(net.dialed).toEqual([
      "192.0.2.1",
      "192.0.2.2",
      "[2606:4700:4700::1111]",
    ]);
    expect(net.closed).toEqual(net.dialed);
  });
  it("stops at a failed TLS handshake and sends nothing", async () => {
    const net = network(() => ({
      tlsOpened: Promise.reject(new Error("synthetic certificate mismatch")),
    }));
    await expect(
      createPinnedEgress(net).fetch(new Request("https://api.example/"), [
        "192.0.2.1",
        "192.0.2.2",
      ]),
    ).rejects.toThrow("certificate mismatch");
    expect(net.dialed).toEqual(["192.0.2.1"]);
    expect(net.sent()).toBe("");
    expect(net.closed).toHaveLength(1);
  });
  it("fails when no supplied address answers", async () => {
    await expect(
      createPinnedEgress(network(() => refused)).fetch(
        new Request("https://api.example/"),
        ["192.0.2.1"],
      ),
    ).rejects.toThrow("No supplied address was reachable");
  });
  it("closes the socket on abort even when nobody is reading the body", async () => {
    const net = network(() => ({ wire: [head("200 OK")], open: true }));
    const controller = new AbortController();
    const request = new Request("https://api.example/", {
      signal: controller.signal,
    });
    const response = await createPinnedEgress(net).fetch(request, [
      "192.0.2.1",
    ]);
    controller.abort();
    await vi.waitFor(() => expect(net.closed).not.toHaveLength(0));
    await expect(response.text()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("DNS over HTTPS", () => {
  const resolver = (answers: Record<string, object | Response>) => {
    const asked: URL[] = [];
    const resolverFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      asked.push(url);
      const reply = answers[url.searchParams.get("type") ?? ""] ?? {
        Status: 0,
      };
      return reply instanceof Response ? reply : Response.json(reply);
    };
    const egress = createPinnedEgress({
      ...network(() => ({})),
      resolverFetch,
    });
    return { asked, egress };
  };
  it("asks the fixed resolver for both families every time", async () => {
    const { asked, egress } = resolver({
      A: {
        Status: 0,
        Answer: [
          { type: 5, data: "alias.example." },
          { type: 1, data: "93.184.216.34" },
        ],
      },
      AAAA: { Status: 0, Answer: [{ type: 28, data: "2606:4700::1" }] },
    });
    for (let i = 0; i < 2; i++)
      expect(await egress.resolve("api.example")).toEqual([
        "93.184.216.34",
        "2606:4700::1",
      ]);
    expect(asked).toHaveLength(4);
    for (const url of asked) {
      expect(`${url.origin}${url.pathname}`).toBe(RESOLVER_URL);
      expect(url.searchParams.get("name")).toBe("api.example");
    }
  });
  it.each<[string, Record<string, object | Response>]>([
    ["one family fails", { AAAA: { Status: 2 } }],
    ["the name doesn't exist", { A: { Status: 3 } }],
    ["an answer is truncated", { A: { Status: 0, TC: true } }],
    [
      "an answer isn't an address",
      { A: { Status: 0, Answer: [{ type: 1, data: "api.example" }] } },
    ],
    ["the resolver errors", { A: new Response("no", { status: 500 }) }],
    ["the resolver redirects", { A: new Response(null, { status: 302 }) }],
    ["the reply isn't JSON", { A: new Response("<html>") }],
    ["the reply is oversized", { A: new Response("x".repeat(70_000)) }],
    [
      "there are too many addresses",
      {
        A: {
          Status: 0,
          Answer: Array.from({ length: 17 }, (_, i) => ({
            type: 1,
            data: `93.184.216.${i}`,
          })),
        },
      },
    ],
  ])("fails the lookup when %s", async (_case, answers) => {
    await expect(
      resolver(answers).egress.resolve("api.example"),
    ).rejects.toThrow();
  });
  it.each(["127.1", "0x5db8d822", "093.184.216.34", "2606:4700:0:0:0:0:0:1"])(
    "rejects noncanonical DoH text %s",
    async (data) => {
      await expect(
        resolver({
          A: { Status: 0, Answer: [{ type: 1, data }] },
        }).egress.resolve("api.example"),
      ).rejects.toThrow("Resolution failed");
    },
  );
  it("gives guardedFetch a private answer to refuse, so nothing is dialed", async () => {
    const net = network(() => ({}));
    const { egress } = resolver({
      A: {
        Status: 0,
        Answer: [
          { type: 1, data: "93.184.216.34" },
          { type: 1, data: "10.0.0.1" },
        ],
      },
    });
    const pinned = createPinnedEgress(net);
    await expect(
      guardedFetch({ resolve: egress.resolve, fetch: pinned.fetch })(
        "https://api.example/",
      ),
    ).rejects.toThrow("Unsafe resolution");
    expect(net.dialed).toEqual([]);
  });
});

it("unbrackets an IPv6 literal for TLS identity verification", async () => {
  const net = network(() => ({ wire: [head("200 OK", "Content-Length: 0")] }));
  const response = await createPinnedEgress(net).fetch(
    new Request("https://[2606:4700::1]/mcp"),
    ["2606:4700::1"],
  );
  await response.text();
  expect(net.serverNames).toEqual(["2606:4700::1"]);
});
