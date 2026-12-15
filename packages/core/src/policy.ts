import type { Risk } from "./risk";

export type PolicyDecision = "allow" | "deny" | "approve";
export interface PolicyRule {
  readonly serverGlob: string;
  readonly toolGlob: string;
  readonly effect: PolicyDecision;
  readonly priority: number;
}
export interface PolicyInput {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly serverId: string;
  readonly serverSlug: string;
  readonly toolName: string;
  /** From `toolRisk`: the owner's setting, or a guess from annotations. */
  readonly risk: Risk;
  readonly rules: readonly PolicyRule[];
}

const isExact = (glob: string) => !/[*?]/.test(glob);

/** `*` matches any run of characters and `?` exactly one; matching is
 * case-sensitive and covers the whole value. Backtracks only to the latest `*`, so
 * the cost is bounded by the product of the lengths for any pattern.
 */
export function matchesGlob(glob: string, value: string): boolean {
  let g = 0;
  let v = 0;
  let star = -1;
  let resume = 0;
  while (v < value.length) {
    if (glob[g] === "*") {
      star = g++;
      resume = v;
    } else if (glob[g] === "?" || glob[g] === value[v]) {
      g++;
      v++;
    } else if (star >= 0) {
      g = star + 1;
      v = ++resume;
    } else return false;
  }
  while (glob[g] === "*") g++;
  return g === glob.length;
}

/** Orders globs that match the same value: an exact name first, then more literal
 * characters, then more `?`. Stored globs are at most 128 characters.
 */
function specificity(glob: string): number {
  if (isExact(glob)) return Number.POSITIVE_INFINITY;
  const literals = glob.replace(/[*?]/g, "").length;
  const singles = glob.replace(/[^?]/g, "").length;
  return literals * 1000 + singles;
}

interface Candidate {
  readonly rule: PolicyRule;
  readonly server: number;
  readonly tool: number;
}
const overrides = (a: Candidate, b: Candidate) =>
  a.server >= b.server &&
  a.tool >= b.tool &&
  (a.server > b.server || a.tool > b.tool);

/** Pure and order-independent. Nothing matches: deny. Otherwise:
 * 1. A rule is overridden by a matching rule that is at least as specific for both
 *    the server and the tool, and more specific for one of them. When each is more
 *    specific on a different side, neither overrides the other.
 * 2. Among the rules left, any deny wins.
 * 3. Then the highest priority wins, and approve beats allow at equal priority.
 * 4. A wildcard tool glob can't silently allow a tool that isn't read-only: the
 *    result is approve. Naming the tool exactly is how the owner allows it.
 */
export function decide(input: PolicyInput): PolicyDecision {
  const matching = input.rules
    .filter(
      (rule) =>
        matchesGlob(rule.serverGlob, input.serverSlug) &&
        matchesGlob(rule.toolGlob, input.toolName),
    )
    .map((rule) => ({
      rule,
      server: specificity(rule.serverGlob),
      tool: specificity(rule.toolGlob),
    }));
  const effective = matching
    .filter((rule) => !matching.some((other) => overrides(other, rule)))
    .map(({ rule }) => rule);
  if (!effective.length || effective.some((rule) => rule.effect === "deny"))
    return "deny";
  const top = Math.max(...effective.map((rule) => rule.priority));
  const deciding = effective.filter((rule) => rule.priority === top);
  if (deciding.some((rule) => rule.effect === "approve")) return "approve";
  return input.risk === "read" ||
    deciding.some((rule) => isExact(rule.toolGlob))
    ? "allow"
    : "approve";
}
