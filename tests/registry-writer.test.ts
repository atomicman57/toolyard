import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
async function sources(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory())
        return entry.name === "node_modules" || entry.name === "dist"
          ? []
          : sources(path);
      return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".test.ts")
        ? [path]
        : [];
    }),
  );
  return nested.flat();
}

/** RegistryCoordinator serializes every registry write for a workspace. Runtime
 * code anywhere else that mutates servers or the catalog would race it, so this
 * guard fails on any such call outside the coordinator (the db package defines
 * the operations, and tests seed fixtures directly).
 */
it("keeps the registry coordinator the sole writer of servers and catalogs", async () => {
  const writes =
    /\.(?:catalog\.(?:sync|approve|failure)|servers\.(?:create|update|setEnabled|remove))\s*\(/;
  const offenders: string[] = [];
  for (const base of ["apps", "packages"])
    for (const file of await sources(join(root, base))) {
      const name = relative(root, file);
      if (
        name.startsWith("packages/db/") ||
        name === "apps/gateway/src/registry.ts"
      )
        continue;
      if (writes.test(await readFile(file, "utf8"))) offenders.push(name);
    }
  expect(offenders).toEqual([]);
});
