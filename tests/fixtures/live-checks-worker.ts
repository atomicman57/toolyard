import { connect } from "cloudflare:sockets";
import { runChecks } from "../../scripts/live-checks/checks";
import worker from "../../scripts/live-checks/worker";

/** Runs the real checks over real workerd sockets, with DNS and dialing pointed at
 * the local origin: adapters may only dial port 443, which a test can't bind.
 */
export default {
  async fetch(
    request: Request,
    env: { PORT: string; ORIGIN_HOST: string; LIVE_CHECK_TOKEN: string },
  ): Promise<Response> {
    const path = new URL(request.url).pathname;
    // The deployed Worker's own entry, for its authentication.
    if (path === "/entry") return worker.fetch(request, env);
    if (path === "/unconfigured") return worker.fetch(request, {});
    return Response.json(
      await runChecks({
        origin: env.ORIGIN_HOST,
        resolverFetch: async (input) => {
          const type = new URL(String(input)).searchParams.get("type");
          return Response.json({
            Status: 0,
            Answer:
              type === "A"
                ? [{ type: 1, data: "127.0.0.1" }]
                : [{ type: 28, data: "::1" }],
          });
        },
        connect: ({ hostname, port }, options) => {
          if (port !== 443) throw new Error("unexpected port");
          // Keep the Cloudflare probe local: nothing may leave the machine.
          if (hostname === "1.1.1.1") throw new Error("synthetic block");
          return connect({ hostname, port: Number(env.PORT) }, options);
        },
      }),
    );
  },
};
