/** Decode only the form fixture's supported entities, in one pass. A newly
 * produced ampersand must never become another entity in the same read. */
export function decodeFieldAttribute(value: string): string {
  return value.replace(/&(amp|quot);/g, (_match, entity: string) =>
    entity === "amp" ? "&" : '"',
  );
}
