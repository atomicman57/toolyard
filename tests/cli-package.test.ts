import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
it("packs a standalone versioned CLI and runs it without workspace modules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "toolyard-package-test-"));
  try {
    await run(process.execPath, ["scripts/pack-cli.mjs", dir]);
    await run("tar", ["-xzf", join(dir, "toolyard-0.1.0.tgz"), "-C", dir]);
    const manifest = JSON.parse(
      await readFile(join(dir, "package/package.json"), "utf8"),
    ) as { name: string; version: string; dependencies?: unknown };
    expect(manifest).toMatchObject({ name: "toolyard", version: "0.1.0" });
    expect(manifest.dependencies).toBeUndefined();
    const notices = await readFile(
      join(dir, "package/THIRD_PARTY_LICENSES.txt"),
      "utf8",
    );
    expect(notices).toContain("@modelcontextprotocol/client@");
    expect(notices).toContain("ws@");
    const cli = join(dir, "package/dist/main.js");
    expect(
      (
        await run(process.execPath, [cli, "--version"], { cwd: dir })
      ).stdout.trim(),
    ).toBe(manifest.version);
    expect(
      (await run(process.execPath, [cli, "--help"], { cwd: dir })).stdout,
    ).toContain("credential-storage");
    const listing = (
      await run("tar", ["-tzf", join(dir, "toolyard-0.1.0.tgz")])
    ).stdout;
    expect(listing).not.toMatch(
      /node_modules|\.env|credentials|owner\.json|agent\.json|src\//,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
