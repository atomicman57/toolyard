import {
  type RegistryBindings,
  RegistryCoordinator,
  type RegistryRuntime,
} from "../../apps/gateway/src/registry";
import { fingerprint } from "./registry-core";
export class TestRegistryCoordinator extends RegistryCoordinator {
  protected override runtime(): RegistryRuntime {
    const env = this.env as RegistryBindings & {
      DOWNSTREAM: { fetch: typeof fetch };
    };
    return {
      core: { fingerprint },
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
      egress: {
        resolve: async () => ["93.184.216.34"],
        fetch: (request) => env.DOWNSTREAM.fetch(request),
      },
    };
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
