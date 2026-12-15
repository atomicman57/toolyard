import { chmod, lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CLIENTS, clientConfig } from "../packages/cli/src/config";
import { readPrivate, writePrivate } from "../packages/cli/src/storage";

it.each(CLIENTS)(
  "snapshots the documented %s client shape without a credential",
  (client) => {
    const config = clientConfig(client, "https://gateway.example");
    expect(config).toMatchSnapshot();
    expect(config).not.toMatch(/ty_(test|live)_/);
    if (client !== "codex") expect(JSON.parse(config)).toBeTypeOf("object");
  },
);
it.each([
  "http://gateway.example",
  "https://gateway.example/",
  "https://user:pass@gateway.example",
  "https://gateway.example/mcp?token=bad",
])("refuses a noncanonical origin %s", (origin) =>
  expect(() => clientConfig("codex", origin)).toThrow(),
);
it("stores private credentials atomically and rejects symlinks or world-readable files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toolyard-private-"));
  try {
    const file = join(directory, "credentials.json");
    await writePrivate(file, { token: "synthetic" });
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect(await readPrivate(file)).toEqual({ token: "synthetic" });
    const link = join(directory, "link.json");
    await symlink(file, link);
    await expect(readPrivate(link)).rejects.toThrow("private regular file");
    await writePrivate(file, { token: "replacement" });
    expect(await readFile(file, "utf8")).not.toContain("synthetic");
    await chmod(file, 0o644);
    await expect(readPrivate(file)).rejects.toThrow("private regular file");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
