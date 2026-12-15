import { outboundUrl } from "@toolyard/url";

export function validServerUrl(value: string): boolean {
  try {
    outboundUrl(value);
    return true;
  } catch {
    return false;
  }
}

/** True when both URLs parse and share scheme, host and port. A credential issued
 * for one origin must never be sent to another, so endpoint changes across
 * origins drop stored secrets.
 */
export function sameOrigin(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
