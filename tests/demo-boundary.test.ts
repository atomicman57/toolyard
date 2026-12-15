import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("lets only demo code delete a workspace, and keeps that code out of production", async () => {
  const source = "apps/gateway/src";
  const read = (file: string) => readFile(`${source}/${file}`, "utf8");
  const callers: string[] = [];
  for (const file of await readdir(source)) {
    const text = await read(file);
    if (text.includes("removeWorkspace")) callers.push(file);
    if (file !== "demo.ts") expect(text).not.toContain('"./demo"');
  }
  expect(callers).toEqual(["demo.ts"]);
});
