import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

interface Runtime {
  origin: string;
  adminToken: string;
  send: (request: Request) => Promise<Response>;
}
/** Production and tests both use the gateway service binding. */
export async function runtime(): Promise<Runtime> {
  const { getCloudflareContext } = await import("@opennextjs/cloudflare");
  const env = (await getCloudflareContext({ async: true })).env as unknown as {
    GATEWAY?: { fetch: (request: Request) => Promise<Response> };
    PUBLIC_ORIGIN?: string;
    GATEWAY_ADMIN_TOKEN?: string;
  };
  if (
    !env.GATEWAY ||
    !env.PUBLIC_ORIGIN ||
    !/^https:\/\//.test(env.PUBLIC_ORIGIN) ||
    !/^tyo_[A-Za-z0-9_-]{43}$/.test(env.GATEWAY_ADMIN_TOKEN ?? "")
  )
    throw new Error("Dashboard binding unavailable");
  return {
    origin: env.PUBLIC_ORIGIN,
    adminToken: env.GATEWAY_ADMIN_TOKEN!,
    send: (request) => env.GATEWAY!.fetch(request),
  };
}
export async function gateway(
  path: string,
  init: RequestInit = {},
  owner = false,
): Promise<Response> {
  const binding = await runtime();
  const incoming = await headers();
  const client =
    incoming.get("CF-Connecting-IP") ??
    (process.env.NODE_ENV === "development" ? "203.0.113.10" : undefined);
  if (!client) throw new Error("Trusted client address missing");
  const forwarded = new Headers(init.headers);
  forwarded.set("CF-Connecting-IP", client);
  if (owner) forwarded.set("Authorization", `Bearer ${binding.adminToken}`);
  return binding.send(
    new Request(binding.origin + path, {
      ...init,
      headers: forwarded,
      redirect: "manual",
    }),
  );
}
export async function requireOwner() {
  const cookie = (await cookies()).toString();
  const response = await gateway("/owner/session", {
    headers: { Cookie: cookie },
  });
  if (!response.ok) redirect("/login");
}
export async function admin<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  await requireOwner();
  const response = await gateway(
    `/admin${path}`,
    {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    true,
  );
  if (!response.ok)
    throw new Error(`Owner request refused (${response.status})`);
  return (response.status === 204 ? undefined : await response.json()) as T;
}
