import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";
/** Private-file fallback. Reject symlinks and permissive files instead of silently
 * reading a token another local account can replace. Never include file data in errors.
 */
export async function readPrivate(file: string): Promise<unknown> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
    throw new Error("Credential file must be a private regular file");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat();
    if (current.ino !== stat.ino || current.dev !== stat.dev)
      throw new Error("Credential file changed");
    return JSON.parse(await handle.readFile("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}
export async function writePrivate(
  file: string,
  value: unknown,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const directory = await lstat(dirname(file));
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    (directory.mode & 0o077) !== 0
  )
    throw new Error("Credential directory must be private");
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
    await chmod(file, 0o600);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
/** Config is operator-authored, never fetched from a server. */
export async function readLocalConfig(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}

export interface CredentialEntry {
  getPassword(): Promise<string | null>;
  setPassword(value: string): Promise<void>;
}
export type EntryFactory = (account: string) => Promise<CredentialEntry>;
const nativeEntry: EntryFactory = async (account) => {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("toolyard", account, {
    linux: { store: "secret-service" },
  });
};
/** No automatic downgrade or credential migration when a keychain is locked. */
export function credentialStorage(
  mode: string | undefined,
  factory: EntryFactory = nativeEntry,
) {
  if (mode !== undefined && mode !== "keychain" && mode !== "file")
    throw new Error("Invalid credential storage");
  return {
    async read(account: string, file: string): Promise<unknown> {
      if (mode === "file") return readPrivate(file);
      const value = await (await factory(account)).getPassword();
      if (value === null) throw new Error("Credential not found");
      return JSON.parse(value) as unknown;
    },
    async write(account: string, file: string, value: unknown): Promise<void> {
      if (mode === "file") return writePrivate(file, value);
      await (await factory(account)).setPassword(JSON.stringify(value));
    },
  };
}
/** Old unbound files are rejected; reissue or rotate explicitly. */
export function savedAgentKey(value: unknown, origin: string): string {
  if (!value || typeof value !== "object")
    throw new Error("Invalid agent credential");
  const saved = value as { origin?: unknown; key?: unknown };
  if (
    saved.origin !== origin ||
    typeof saved.key !== "string" ||
    !/^ty_(test|live)_[A-Za-z0-9_-]{43}$/.test(saved.key)
  )
    throw new Error("Agent credential belongs to a different gateway");
  return saved.key;
}
