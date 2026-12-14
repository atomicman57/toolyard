import { describe, expect, it, vi } from "vitest";
import {
  guardedFetch,
  MAX_ARGUMENT_BYTES,
  outboundUrl,
  publicTool,
  withDownstream,
} from "../packages/proxy/src/index";

describe("outbound admission and address-pinned transport", () => {
  it.each([
    "https://public.example/mcp",
    "https://8.8.8.8",
    "https://[2606:4700:4700::1111]",
  ])("admits public HTTPS destination %s", (value) => {
    expect(outboundUrl(value).protocol).toBe("https:");
  });
  it.each([
    "http://public.example",
    "https://127.0.0.1",
    "https://2130706433",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://x.lan",
    "https://x.corp",
    "https://x.local",
    "https://x.internal",
    "https://localhost",
    "https://public.example:8443",
    "https://user@public.example",
    "https://public.example/#fragment",
    "https://public.example/#",
  ])("rejects %s", (url) => {
    expect(() => outboundUrl(url)).toThrow();
  });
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
  it.each([301, 302, 303, 307, 308])(
    "never follows a %s redirect or forwards credentials to it",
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
            bearer: "synthetic",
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
      bearer: "fake-downstream-credential",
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
