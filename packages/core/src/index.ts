/** Types only. TODO(#2): implement these contracts in https://github.com/atomicman57/toolyard/issues/2.
 * Gateway consumers must inject the implementation; test doubles belong only in tests.
 */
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
  readonly rules: readonly PolicyRule[];
}
export interface GatewayCore {
  /** Deterministic, collision-resistant exposed name, including prefix and overflow rules. */
  exposedName(serverSlug: string, toolName: string): string;
  /** Deny by default; rule precedence/risk belong to issue #2, not gateway code. */
  decide(input: PolicyInput): PolicyDecision | Promise<PolicyDecision>;
}

/** Owner issue #2 supplies canonicalization and fingerprint semantics. Types only. */
export interface RegistryCore {
  fingerprint(definition: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly inputSchema: object;
    readonly outputSchema?: object | undefined;
    readonly annotations?: object | undefined;
  }): Promise<string>;
}
