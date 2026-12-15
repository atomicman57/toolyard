declare module "cloudflare:sockets" {
  import type { EgressConnect } from "../../packages/proxy/src/index";
  export const connect: EgressConnect;
}
