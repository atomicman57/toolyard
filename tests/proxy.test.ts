import { describe, expect, it, vi } from "vitest";
import {
  guardedFetch,
  MAX_ARGUMENT_BYTES,
  publicTool,
  withDownstream,
} from "../packages/proxy/src/index";

describe("outbound admission and address-pinned transport", () => {
  it("checks every resolved address and re-resolves on every request to stop rebinding", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(["93.184.216.34"])
      .mockResolvedValueOnce(["127.0.0.1"]);
    const connect = vi.fn(
      async (_request: Request, _addresses: readonly string[]) =>
        new Response("ok"),
    );
    const request = guardedFetch({ resolve, fetch: connect });
    await request("https://public.example");
    await expect(request("https://public.example")).rejects.toThrow(
      "Unsafe resolution",
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0]?.[1]).toEqual(["93.184.216.34"]);
    for (const addresses of [[], ["93.184.216.34", "10.0.0.1"], ["bad"]])
      await expect(
        guardedFetch({ resolve: async () => addresses, fetch: connect })(
          "https://public.example",
        ),
      ).rejects.toThrow();
  });
  it.each([
    "169.254.169.254",
    "100.100.100.200",
    "fd00:ec2::254",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "fe80::1",
    "::1",
  ])("refuses a name resolving to the internal address %s", async (address) => {
    const connect = vi.fn(async () => new Response("ok"));
    await expect(
      guardedFetch({ resolve: async () => [address], fetch: connect })(
        "https://public.example",
      ),
    ).rejects.toThrow("Unsafe resolution");
    expect(connect).not.toHaveBeenCalled();
  });
  it("pins public IPv6 resolutions and dials IP literals without resolving", async () => {
    const resolve = vi.fn(async () => ["2606:4700:4700::1111", "1.1.1.1"]);
    const connect = vi.fn(
      async (_request: Request, _addresses: readonly string[]) =>
        new Response("ok"),
    );
    const request = guardedFetch({ resolve, fetch: connect });
    await request("https://public.example");
    expect(connect.mock.calls[0]?.[1]).toEqual([
      "2606:4700:4700::1111",
      "1.1.1.1",
    ]);
    await request("https://[2606:4700:4700::1111]/mcp");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[1]?.[1]).toEqual(["2606:4700:4700::1111"]);
  });
  // Every 3xx is refused, not just redirects: the transport never sends a
  // conditional request, so 300 and 304 are as unexpected as 301-308.
  it.each([300, 301, 302, 303, 304, 305, 307, 308, 399])(
    "never follows a %s response or forwards credentials to it",
    async (status) => {
      const connect = vi.fn(async (request: Request) => {
        expect(request.redirect).toBe("manual");
        return new Response(null, {
          status,
          headers: { Location: "https://127.0.0.1/secret" },
        });
      });
      await expect(
        guardedFetch({
          resolve: async () => ["93.184.216.34"],
          fetch: connect,
        })("https://public.example"),
      ).rejects.toThrow("Redirect denied");
      expect(connect).toHaveBeenCalledTimes(1);
    },
  );
  it("allow-lists tool fields", () => {
    const input = {
      name: "echo",
      inputSchema: { type: "object" as const },
      _meta: { secret: "synthetic" },
      extension: "private",
    };
    expect(publicTool(input)).toEqual({
      name: "echo",
      inputSchema: { type: "object" },
    });
  });
  it("sanitizes errors including invalid JSON and over-limit responses", async () => {
    for (const body of ["{", "x".repeat(1024 * 1024 + 1)]) {
      await expect(
        withDownstream(
          {
            url: "https://public.example/mcp",
            credential: {
              header: "Authorization",
              value: "Bearer synthetic",
            },
            signal: AbortSignal.timeout(1000),
            egress: {
              resolve: async () => ["93.184.216.34"],
              fetch: async () =>
                new Response(body, {
                  headers: { "Content-Type": "application/json" },
                }),
            },
          },
          (remote) => remote.list(),
        ),
      ).rejects.toThrow("Downstream unavailable");
    }
    expect(MAX_ARGUMENT_BYTES).toBe(65536);
  });
});
it("receives a real SDK modern change notification", async () => {
  const { default: fake } = await import("../packages/testkit/src/fake-http");
  const controller = new AbortController();
  const changed = vi.fn(async () => {});
  const watching = withDownstream(
    {
      url: "https://fake.example/mcp",
      credential: {
        header: "Authorization",
        value: "Bearer fake-downstream-credential",
      },
      signal: controller.signal,
      egress: {
        resolve: async () => ["93.184.216.34"],
        fetch: (request) => fake.fetch(request),
      },
    },
    (remote) => remote.watch(changed),
  );
  try {
    await expect
      .poll(
        async () =>
          await (
            await fake.fetch(
              new Request("https://fake.example/__listeners", {
                headers: { Authorization: "Bearer fake-downstream-credential" },
              }),
            )
          ).json(),
      )
      .toMatchObject({ modern: 1 });
    await fake.fetch(
      new Request("https://fake.example/__change", {
        headers: { Authorization: "Bearer fake-downstream-credential" },
      }),
    );
    await expect.poll(() => changed.mock.calls.length).toBe(1);
  } finally {
    controller.abort();
    await watching;
  }
});
