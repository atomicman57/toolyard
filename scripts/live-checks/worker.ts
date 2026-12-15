import { connect } from "cloudflare:sockets";
import { runChecks } from "./checks";

interface Env {
  /** Secret, at least 32 characters. The Worker refuses to run without it. */
  readonly LIVE_CHECK_TOKEN?: string;
  /** Hostname of the machine running origin.mjs. Never taken from a request. */
  readonly ORIGIN_HOST?: string;
}
const digest = async (value: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
/** Compares digests without an early exit, so timing says nothing useful. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return (
    left.reduce((diff, byte, i) => diff | (byte ^ (right[i] ?? 0)), 0) === 0
  );
}

/** Temporary diagnostic Worker for docs/live-checks.md. Not part of the gateway:
 * deploy it, run the checks, delete it.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = { "Cache-Control": "no-store" };
    const token = env.LIVE_CHECK_TOKEN ?? "";
    if (token.length < 32 || !env.ORIGIN_HOST)
      return Response.json(
        { error: "not_configured" },
        { status: 503, headers },
      );
    const given = /^Bearer (.+)$/.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    if (!given || !(await sameSecret(given, token)))
      return Response.json({ error: "unauthorized" }, { status: 401, headers });
    if (request.method !== "POST")
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers },
      );
    return Response.json(
      await runChecks({ connect, origin: env.ORIGIN_HOST }),
      { headers },
    );
  },
};
