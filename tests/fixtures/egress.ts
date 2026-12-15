import type { PinnedEgress } from "../../packages/proxy/src/index";

/** Synthetic egress for the registry harness: `upstream-worker.ts` is both the
 * peer and the resolver, so tests can repoint DNS. It proves what guardedFetch
 * admits, not how a real adapter pins connections.
 */
export const syntheticEgress = (downstream: {
  fetch: typeof fetch;
}): PinnedEgress => ({
  resolve: async () =>
    (await downstream.fetch("https://fake.example/__dns")).json(),
  fetch: (request) => downstream.fetch(request),
});
