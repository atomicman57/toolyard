import { chmod, lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CLIENTS, clientConfig } from "../packages/cli/src/config";
import { stdioBridge } from "../packages/cli/src/stdio";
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
it("never follows a redirect with the agent key", async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    response.writeHead(307, { Location: "/elsewhere" }).end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const { port } = server.address() as AddressInfo;
    await expect(
      stdioBridge(`http://127.0.0.1:${port}/mcp`, `ty_test_${"a".repeat(43)}`),
    ).rejects.toThrow();
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).not.toContain("/elsewhere");
  } finally {
    server.close();
  }
});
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

it("binds saved agent credentials to their gateway and rejects legacy unbound files", async () => {
  const { savedAgentKey } = await import("../packages/cli/src/storage");
  const key = `ty_test_${"a".repeat(43)}`;
  expect(
    savedAgentKey(
      { key, origin: "https://gateway.example" },
      "https://gateway.example",
    ),
  ).toBe(key);
  for (const value of [{ key }, { key, origin: "https://other.example" }, null])
    expect(() => savedAgentKey(value, "https://gateway.example")).toThrow();
});
it("uses the native store without touching files and never silently downgrades", async () => {
  const { credentialStorage } = await import("../packages/cli/src/storage");
  let saved: string | null = null;
  const storage = credentialStorage(undefined, async () => ({
    getPassword: async () => saved,
    setPassword: async (value) => {
      saved = value;
    },
  }));
  await expect(storage.read("agent", "unused")).rejects.toThrow("not found");
  await storage.write("agent", "unused", { synthetic: true });
  expect(await storage.read("agent", "unused")).toEqual({ synthetic: true });
  const locked = credentialStorage(undefined, async () => {
    throw new Error("locked");
  });
  await expect(locked.write("agent", "unused", {})).rejects.toThrow("locked");
  expect(() => credentialStorage("unknown")).toThrow();
});
