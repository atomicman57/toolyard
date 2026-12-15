import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
/** Build a standalone source-free npm tarball locally; never publish it. */
export async function packCli(output) {
  const stage = await mkdtemp(join(tmpdir(), "toolyard-package-"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  try {
    await mkdir(output, { recursive: true });
    await mkdir(join(stage, "dist"));
    const { version } = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    );
    await build({
      absWorkingDir: root,
      entryPoints: ["packages/cli/src/main.ts"],
      outfile: join(stage, "dist/main.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      external: ["@napi-rs/keyring"],
      legalComments: "linked",
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
    });
    await chmod(join(stage, "dist/main.js"), 0o755);
    await copyFile(join(root, "LICENSE"), join(stage, "LICENSE"));
    await writeFile(
      join(stage, "README.md"),
      "# Toolyard CLI\n\nNode 24+. Commands: login, config, servers, agents, connect, stdio, audit verify.\nSee the repository docs for credential storage, origin binding and deployment gates.\nNo server, provider, deployment or LLM is contacted by installing this archive.\n",
    );
    await writeFile(
      join(stage, "package.json"),
      `${JSON.stringify({ name: "toolyard", version, description: "Scoped MCP gateway CLI and outbound local connector", type: "module", license: "MIT", bin: { toolyard: "dist/main.js" }, engines: { node: "^24.0.0" }, files: ["dist", "LICENSE", "README.md"], optionalDependencies: { "@napi-rs/keyring": "2.1.3" }, repository: { type: "git", url: "https://github.com/atomicman57/toolyard.git" } }, null, 2)}\n`,
    );
    execFileSync(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--offline",
        "--pack-destination",
        resolve(output),
      ],
      { cwd: stage, stdio: "pipe" },
    );
    return join(resolve(output), `toolyard-${version}.tgz`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await packCli(resolve(process.argv[2] ?? "artifacts"));
  console.log("CLI archive built locally. Nothing published.");
}
