import { canonicalJson } from "./canonical";
import { sha256Hex } from "./sha256";

/** The parts of a tool definition an approval covers. */
export interface ToolDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: object;
  readonly outputSchema?: object | undefined;
  readonly annotations?: object | undefined;
}

/** SHA-256 of the canonical definition. Any change to these five fields changes
 * it; key order and fields outside the list don't. Callers serve only the approved
 * text, so an unlisted field such as the display title can't drift either.
 */
export function toolFingerprint(definition: ToolDefinition): string {
  const { name, description, inputSchema, outputSchema, annotations } =
    definition;
  return sha256Hex(
    canonicalJson({
      name,
      description,
      inputSchema,
      outputSchema,
      annotations,
    }),
  );
}

/** Binds an approval to exact arguments: equal only for equal JSON values. */
export function argumentsHash(args: Readonly<Record<string, unknown>>): string {
  return sha256Hex(canonicalJson(args));
}
