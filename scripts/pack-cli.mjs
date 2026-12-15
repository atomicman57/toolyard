import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    const bundled = await build({
      metafile: true,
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
    // Preserve notices for every third-party package actually included in the
    // bundle. Do not ship dependency paths or the build machine's source tree.
    const packages = new Map();
    for (const input of Object.keys(bundled.metafile.inputs)) {
      if (!input.includes("node_modules/")) continue;
      let directory = dirname(resolve(root, input));
      while (directory.includes("node_modules")) {
        let metadata;
        try {
          metadata = JSON.parse(
            await readFile(join(directory, "package.json"), "utf8"),
          );
        } catch {
          /* Try the enclosing package directory. */
        }
        if (metadata?.name) {
          packages.set(`${metadata.name}@${metadata.version}`, directory);
          break;
        }
        directory = dirname(directory);
      }
    }
    const notices = [];
    for (const [name, directory] of [...packages].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const files = (await readdir(directory, { withFileTypes: true })).filter(
        (entry) =>
          entry.isFile() && /^(licen[cs]e|notice)(?:[.-]|$)/i.test(entry.name),
      );
      if (!files.length)
        throw new Error(`Bundled package lacks license notice: ${name}`);
      notices.push(
        `=== ${name} ===\n${(await Promise.all(files.map((file) => readFile(join(directory, file.name), "utf8")))).join("\n")}`,
      );
    }
    await writeFile(
      join(stage, "THIRD_PARTY_LICENSES.txt"),
      `${notices.join("\n\n")}\n`,
    );
    await chmod(join(stage, "dist/main.js"), 0o755);
    await copyFile(join(root, "LICENSE"), join(stage, "LICENSE"));
    await writeFile(
      join(stage, "README.md"),
      "# Toolyard CLI\n\nNode 24+. Commands: login, config, servers, agents, connect, stdio, audit verify.\nSee the repository docs for credential storage, origin binding and deployment gates.\nNo server, provider, deployment or LLM is contacted by installing this archive.\n",
    );
    await writeFile(
      join(stage, "package.json"),
      `${JSON.stringify({ name: "toolyard", version, description: "Scoped MCP gateway CLI and outbound local connector", type: "module", license: "MIT", bin: { toolyard: "dist/main.js" }, engines: { node: "^24.0.0" }, files: ["dist", "LICENSE", "THIRD_PARTY_LICENSES.txt", "README.md"], optionalDependencies: { "@napi-rs/keyring": "2.1.3" }, repository: { type: "git", url: "https://github.com/atomicman57/toolyard.git" } }, null, 2)}\n`,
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
