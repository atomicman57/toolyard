import { canonicalJson } from "./canonical";
import { sha256Hex } from "./sha256";

/** The strictest tool-name limit among common clients (OpenAI function names). */
export const MAX_EXPOSED_NAME = 64;
const SEPARATOR = "__";
const HASH_LENGTH = 20;
const HASHED = new RegExp(`_[0-9a-f]{${HASH_LENGTH}}$`);

/** Name an agent sees for a server's tool: `<slug>__<tool>`, only
 * `[a-zA-Z0-9_-]`, at most 64 characters, and different for every (slug, tool).
 *
 * The readable form is used only when it can be read back unambiguously. Otherwise
 * the name is cut short and ends in `_` plus 80 bits of SHA-256 over the exact
 * pair. That covers names that are too long or contain other characters, slugs
 * that blur the separator (`a_` + `b` against `a` + `_b`), and upstream tools named
 * to look like a hashed name, which could otherwise collide on purpose.
 */
export function exposedName(serverSlug: string, toolName: string): string {
  const readable = `${serverSlug}${SEPARATOR}${toolName}`;
  if (
    readable.length <= MAX_EXPOSED_NAME &&
    /^[a-zA-Z0-9-][a-zA-Z0-9_-]*$/.test(serverSlug) &&
    /^[a-zA-Z0-9_-]+$/.test(toolName) &&
    !serverSlug.includes(SEPARATOR) &&
    !serverSlug.endsWith("_") &&
    !HASHED.test(readable)
  )
    return readable;
  const hash = sha256Hex(
    canonicalJson(["toolyard-name-v1", serverSlug, toolName]),
  ).slice(0, HASH_LENGTH);
  const prefix = readable
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, MAX_EXPOSED_NAME - HASH_LENGTH - 1);
  return `${prefix}_${hash}`;
}
