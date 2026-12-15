/** A link target only if it is a plain https URL. React renders `javascript:` links as
 * given, and this URL is built from metadata a downstream server controls.
 */
export function safeLink(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password
    ? url.href
    : undefined;
}
/** Make bidi controls, zero-width characters and unsafe controls visible before review. */
export function visibleText(value: string): string {
  return value.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: owner review must expose controls
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
