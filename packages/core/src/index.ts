/** Deterministic decisions with no I/O, no platform globals and no dependencies.
 * Semantics are recorded in docs/adr/0004-core-semantics.md.
 */
import { type ToolDefinition, toolFingerprint } from "./fingerprint";
import { exposedName } from "./names";
import { decide, type PolicyDecision, type PolicyInput } from "./policy";

export {
  CanonicalJsonError,
  canonicalJson,
  MAX_CANONICAL_DEPTH,
} from "./canonical";
export {
  argumentsHash,
  type ToolDefinition,
  toolFingerprint,
} from "./fingerprint";
export { exposedName, MAX_EXPOSED_NAME } from "./names";
export {
  decide,
  matchesGlob,
  type PolicyDecision,
  type PolicyInput,
  type PolicyRule,
} from "./policy";
export { isRisk, RISKS, type Risk, toolRisk } from "./risk";
export { sha256Hex } from "./sha256";

/** What the gateway needs from core. Injected, so tests can observe the calls. */
export interface GatewayCore {
  exposedName(serverSlug: string, toolName: string): string;
  decide(input: PolicyInput): PolicyDecision | Promise<PolicyDecision>;
}
/** What the registry needs from core. */
export interface RegistryCore {
  fingerprint(definition: ToolDefinition): Promise<string>;
}
export const core: GatewayCore & RegistryCore = {
  exposedName,
  decide,
  fingerprint: async (definition) => toolFingerprint(definition),
};
