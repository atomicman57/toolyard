import { argumentsHash } from "@toolyard/core";
import { type Keyring, workspaceMacKey } from "@toolyard/vault";

/** Identifies a call's arguments in approvals and audit events. Keyed per workspace:
 * arguments are often guessable, and a plain hash would confirm a guess to anyone who
 * can read the journal, a webhook or the dead-letter queue.
 */
export async function keyedArgumentsHash(
  keyring: Keyring,
  workspaceId: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await workspaceMacKey(keyring, workspaceId, "arguments"),
    new TextEncoder().encode(argumentsHash(args)),
  );
  return Array.from(new Uint8Array(mac), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
