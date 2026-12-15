import demo from "../../apps/gateway/src/demo";

export {
  DemoApproval,
  DemoDirectory,
  DemoRegistry,
  DemoRoom,
} from "../../apps/gateway/src/demo";
/** Miniflare's HTTP edge rejects a foreign Origin before invoking the Worker.
 * Restore the synthetic browser header only in this local test wrapper. */
export default {
  ...demo,
  fetch(request: Request, env: Parameters<typeof demo.fetch>[1]) {
    request = new Request(request);
    const origin = request.headers.get("x-test-origin");
    if (origin) request.headers.set("Origin", origin);
    return demo.fetch(request, env);
  },
};
