import {
  createPinnedEgress,
  type EgressConnect,
  HttpFramingError,
  type PinnedEgress,
} from "../../packages/proxy/src/index";

export interface CheckResult {
  readonly name: string;
  /** `info` reports platform behavior that is neither right nor wrong. */
  readonly status: "pass" | "fail" | "skip" | "info";
  readonly detail: string;
}
export interface CheckOptions {
  readonly connect: EgressConnect;
  readonly resolverFetch?: typeof fetch;
  /** Public hostname of scripts/live-checks/origin.mjs. */
  readonly origin: string;
}
interface Target {
  readonly egress: PinnedEgress;
  readonly origin: string;
  readonly ipv4: string | undefined;
  readonly ipv6: string | undefined;
}
type Outcome = Omit<CheckResult, "name">;
const pass = (detail: string): Outcome => ({ status: "pass", detail });
const fail = (detail: string): Outcome => ({ status: "fail", detail });
const skip = (detail: string): Outcome => ({ status: "skip", detail });
const reason = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";

const get = (
  { egress, origin }: Target,
  path: string,
  address: string,
  options: { host?: string; signal?: AbortSignal } = {},
) =>
  egress.fetch(
    new Request(`https://${options.host ?? origin}${path}`, {
      redirect: "manual",
      signal: options.signal ?? AbortSignal.timeout(10_000),
    }),
    [address],
  );

/** The origin sends a deliberately broken response; reading it must fail, and
 * because of the framing rather than a timeout or a dropped connection.
 */
const refusesFraming =
  (path: string) =>
  async (target: Target): Promise<Outcome> => {
    if (!target.ipv4) return skip("origin has no A record");
    try {
      const text = await (await get(target, path, target.ipv4)).text();
      return fail(`accepted ${text.length} characters`);
    } catch (error) {
      return error instanceof HttpFramingError
        ? pass(error.message)
        : fail(reason(error));
    }
  };
const reads =
  (
    path: string,
    expected: (target: Target) => string,
    family: "ipv4" | "ipv6",
  ) =>
  async (target: Target): Promise<Outcome> => {
    const address = target[family];
    if (!address)
      return skip(`origin has no ${family === "ipv4" ? "A" : "AAAA"} record`);
    const text = await (await get(target, path, address)).text();
    return text === expected(target)
      ? pass(`${address} port 443 answered`)
      : fail(`unexpected body of ${text.length} characters`);
  };

const checks: ReadonlyArray<[string, (target: Target) => Promise<Outcome>]> = [
  [
    "connect() accepts an IPv4 literal on port 443",
    reads("/ok", () => "ok", "ipv4"),
  ],
  [
    "connect() accepts an IPv6 literal on port 443",
    reads("/ok", () => "ok", "ipv6"),
  ],
  [
    "startTls() sends expectedServerHostname as SNI",
    reads("/sni", ({ origin }) => origin, "ipv4"),
  ],
  [
    "startTls() rejects a certificate for another name",
    async (target) => {
      if (!target.ipv4) return skip("origin has no A record");
      // First prove the peer answers under its own name. Otherwise a dead route or a
      // startTls() that always throws would look like a rejected certificate.
      await (await get(target, "/ok", target.ipv4)).text();
      try {
        // Same peer, but a name its certificate can't cover.
        await get(target, "/ok", target.ipv4, {
          host: "certificate-mismatch.example.com",
        });
      } catch (error) {
        return pass(reason(error));
      }
      return fail("the mismatched certificate was accepted");
    },
  ],
  ["Content-Length truncation is an error", refusesFraming("/truncated")],
  ["oversized headers are refused", refusesFraming("/oversized-headers")],
  [
    "both Content-Length and Transfer-Encoding are refused",
    refusesFraming("/both-framings"),
  ],
  [
    "an HTTP/1.0 body is read until close",
    reads("/http10", () => "read to close", "ipv4"),
  ],
  [
    "a chunked stream arrives as it is sent, and abort ends it",
    async (target) => {
      if (!target.ipv4) return skip("origin has no A record");
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await get(target, "/stream", target.ipv4, {
          signal: controller.signal,
        });
        const reader = response.body?.getReader();
        // The origin never ends this body, so a buffering client would hang.
        const first = new TextDecoder().decode((await reader?.read())?.value);
        if (first !== "data: 1\n\n") return fail("first event not delivered");
        controller.abort();
        try {
          await reader?.read();
        } catch (error) {
          return error instanceof Error && error.name === "AbortError"
            ? pass("first event delivered; abort gave AbortError")
            : fail(reason(error));
        }
        return fail("abort did not end the stream");
      } finally {
        clearTimeout(deadline);
      }
    },
  ],
  [
    "connect() to a Cloudflare address",
    async ({ egress }) => {
      try {
        await egress.fetch(
          new Request("https://one.one.one.one/", {
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          }),
          ["1.1.1.1"],
        );
      } catch (error) {
        return {
          status: "info",
          detail: `blocked, as documented (${reason(error)})`,
        };
      }
      return {
        status: "info",
        detail: "reachable: ADR-0003's Cloudflare limitation may be outdated",
      };
    },
  ],
];

/** Runs every check in order and never throws. Only `origin` and one fixed
 * Cloudflare address are ever contacted.
 */
export async function runChecks(options: CheckOptions): Promise<CheckResult[]> {
  const egress = createPinnedEgress(options);
  let addresses: readonly string[];
  try {
    addresses = await egress.resolve(options.origin);
  } catch (error) {
    return [{ name: "DNS over HTTPS", status: "fail", detail: reason(error) }];
  }
  const target: Target = {
    egress,
    origin: options.origin,
    ipv4: addresses.find((address) => !address.includes(":")),
    ipv6: addresses.find((address) => address.includes(":")),
  };
  const results: CheckResult[] = [
    {
      name: "DNS over HTTPS",
      status: addresses.length ? "pass" : "fail",
      detail: `${addresses.length} address(es) for the origin`,
    },
  ];
  for (const [name, check] of checks) {
    try {
      results.push({ name, ...(await check(target)) });
    } catch (error) {
      results.push({ name, ...fail(reason(error)) });
    }
  }
  return results;
}
