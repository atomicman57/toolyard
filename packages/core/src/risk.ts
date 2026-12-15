/** What a tool can do. `money` and `message` are never inferred: only the owner
 * can set them.
 */
export const RISKS = [
  "read",
  "write",
  "destructive",
  "money",
  "message",
] as const;
export type Risk = (typeof RISKS)[number];
export const isRisk = (value: unknown): value is Risk =>
  (RISKS as readonly unknown[]).includes(value);

/** The owner's setting when there is one. Otherwise the upstream's annotations,
 * read with the MCP defaults (not read-only, destructive). They are unverified
 * claims, so contradictory or malformed hints resolve to the riskier reading.
 */
export function toolRisk(
  annotations: object | undefined,
  ownerRisk?: Risk | null,
): Risk {
  if (ownerRisk) return ownerRisk;
  const hints: { readOnlyHint?: unknown; destructiveHint?: unknown } =
    annotations ?? {};
  if (hints.destructiveHint === true) return "destructive";
  if (hints.readOnlyHint === true) return "read";
  return hints.destructiveHint === false ? "write" : "destructive";
}
