import {
  type RegistryBindings,
  RegistryCoordinator,
  type RegistryRuntime,
} from "../../apps/gateway/src/registry";
import { core } from "../../packages/core/src/index";
import { syntheticEgress } from "./egress";
export class TestRegistryCoordinator extends RegistryCoordinator {
  protected override runtime(): RegistryRuntime {
    const env = this.env as RegistryBindings & {
      DOWNSTREAM: { fetch: typeof fetch };
    };
    return {
      core,
      keyring: {
        currentVersion: 1,
        get: () =>
          crypto.subtle.importKey(
            "raw",
            new Uint8Array(32).fill(7),
            "AES-GCM",
            false,
            ["encrypt", "decrypt"],
          ),
      },
      egress: syntheticEgress(env.DOWNSTREAM),
      publicOrigin: "https://gateway.test",
    };
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
