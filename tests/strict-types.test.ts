import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

function compile(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "toolyard-types-"));
  try {
    writeFileSync(join(directory, "fixture.ts"), source);
    writeFileSync(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: fileURLToPath(
          new URL("../packages/config/tsconfig.json", import.meta.url),
        ),
        files: ["fixture.ts"],
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../node_modules/typescript/bin/tsc", import.meta.url),
        ),
        "--project",
        join(directory, "tsconfig.json"),
        "--pretty",
        "false",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("shared compiler safety guarantees", () => {
  it.each([
    [
      "strict null handling",
      "const value: string = null; export { value };",
      2322,
    ],
    [
      "checked indexed access",
      "const values: string[] = []; const value: string = values[0]; export { value };",
      2322,
    ],
    [
      "exact optional properties",
      "const value: { name?: string } = { name: undefined }; export { value };",
      2375,
    ],
    [
      "no implicit any",
      "export function identity(value) { return value; }",
      7006,
    ],
    [
      "complete return paths",
      "export function choose(flag: boolean) { if (flag) return 1; }",
      7030,
    ],
    [
      "explicit index signature access",
      "const values: Record<string, number> = {}; export const value = values.missing;",
      4111,
    ],
    [
      "resolved side-effect imports",
      'import "./missing-module.js"; export {};',
      2882,
    ],
  ] as const)("rejects %s", (_name, source, code) => {
    const result = compile(source);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`TS${code}:`);
  });

  it("accepts narrowed indexed access and explicit optional values", () => {
    const result = compile(
      'export function first(values: string[]): string { return values[0] ?? "empty"; } export const value: { name?: string | undefined } = { name: undefined };',
    );
    expect(result.output).toBe("");
    expect(result.status).toBe(0);
  });
});
