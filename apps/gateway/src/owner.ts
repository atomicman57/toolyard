import type { repositories } from "@toolyard/db";
import { hashApiKey } from "./keys";

type ScopedRepositories = ReturnType<typeof repositories>;
const TOKEN = /^tyo_[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
export const OWNER_COOKIE = "__Host-toolyard-owner";
/** Long enough to sign in and decide, short enough for a shared computer. */
export const OWNER_SESSION_SECONDS = 30 * 60;

/** The deployment's one owner, who holds a random 256-bit token. Only its SHA-256
 * is configured. The token's entropy is what makes a fast hash enough here; a
 * chosen password would need a slow one, so the token format is enforced.
 */
export interface Owner {
  verify(token: string | undefined): Promise<boolean>;
  /** Ties browser sessions to this token without storing anything derived directly
   * from it. Changing the token changes this, which ends every session.
   */
  readonly credentialId: Promise<string>;
}
export function ownerCredential(tokenHash: string): Owner {
  if (!HASH.test(tokenHash)) throw new Error("invalid_owner_token_hash");
  return {
    credentialId: hashApiKey(`toolyard-owner-session:${tokenHash}`),
    verify: async (token) => {
      if (!token || !TOKEN.test(token)) return false;
      const presented = await hashApiKey(token);
      let difference = 0;
      for (let index = 0; index < tokenHash.length; index++)
        difference |= presented.charCodeAt(index) ^ tokenHash.charCodeAt(index);
      return difference === 0;
    },
  };
}

function cookie(request: Request): string | undefined {
  for (const pair of (request.headers.get("Cookie") ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0 && pair.slice(0, separator).trim() === OWNER_COOKIE)
      return pair.slice(separator + 1).trim();
  }
  return undefined;
}
const attributes = "Path=/; Secure; HttpOnly; SameSite=Lax";

/** Browser sessions for the pages the owner must see in person: consenting to a
 * client and finishing a connection. The cookie is never accepted by `/admin` or
 * `/mcp`, so a page that rides on it can't administer the gateway.
 *
 * SameSite is Lax rather than Strict because both pages are reached by top-level
 * navigation from another site.
 */
export function ownerSessions(owner: Owner, repo: ScopedRepositories) {
  // Called only after trusted token or WebAuthn verification, never from a public
  // handler without authentication. The session format stays shared with OAuth.
  const create = async () => {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) =>
      value.toString(16).padStart(2, "0"),
    ).join("");
    const now = Date.now();
    await repo.ownerSessions.create(
      {
        idHash: await hashApiKey(id),
        credentialId: await owner.credentialId,
        expiresAt: now + OWNER_SESSION_SECONDS * 1000,
      },
      now,
    );
    return `${OWNER_COOKIE}=${id}; Max-Age=${OWNER_SESSION_SECONDS}; ${attributes}`;
  };
  return {
    /** Returns the Set-Cookie value for a correct token. */
    async open(token: string | undefined): Promise<string | undefined> {
      if (!(await owner.verify(token))) return undefined;
      return create();
    },
    create,
    async close(request: Request): Promise<void> {
      const id = cookie(request);
      if (id && HASH.test(id))
        await repo.ownerSessions.remove(await hashApiKey(id));
    },
    async active(request: Request): Promise<boolean> {
      const id = cookie(request);
      return (
        id !== undefined &&
        HASH.test(id) &&
        repo.ownerSessions.active(
          await hashApiKey(id),
          await owner.credentialId,
          Date.now(),
        )
      );
    },
  };
}
