import { describe, expect, it } from "vitest";
import {
  type Envelope,
  type Keyring,
  VaultError,
  vault,
  workspaceMacKey,
} from "./index";

const context = {
  workspaceId: "workspace-a",
  serverId: "server-a",
  field: "bearer",
};
const plaintext = new TextEncoder().encode("fake-downstream-credential");
async function key(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}
async function keyring(): Promise<Keyring> {
  const keys = new Map([
    [1, await key()],
    [2, await key()],
  ]);
  return {
    currentVersion: 1,
    get: async (version) => {
      const value = keys.get(version);
      if (!value) throw new Error("unavailable");
      return value;
    },
  };
}
describe("envelope vault", () => {
  it("round-trips empty, Unicode and binary values with fresh DEKs and nonces", async () => {
    const service = vault(await keyring());
    for (const value of [
      new Uint8Array(),
      new TextEncoder().encode("snow: 雪"),
      new Uint8Array([0, 255, 1]),
    ]) {
      const a = await service.seal(context, value);
      const b = await service.seal(context, value);
      expect(await service.open(context, a)).toEqual(value);
      expect(a.ciphertext).not.toEqual(b.ciphertext);
      expect(a.wrappedDek).not.toEqual(b.wrappedDek);
      expect(a.iv).not.toEqual(a.wrapIv);
    }
  });
  it.each(["workspaceId", "serverId", "field"] as const)(
    "rejects an AAD swap of %s",
    async (field) => {
      const service = vault(await keyring());
      const envelope = await service.seal(context, plaintext);
      const swapped = { ...context, [field]: "other" };
      await expect(service.open(swapped, envelope)).rejects.toThrow(VaultError);
      await expect(service.rewrap(swapped, envelope)).rejects.toThrow(
        VaultError,
      );
    },
  );
  it.each(["ciphertext", "iv", "wrappedDek", "wrapIv"] as const)(
    "rejects tampering with %s without exposing values",
    async (field) => {
      const service = vault(await keyring());
      const envelope = await service.seal(context, plaintext);
      const bytes = new Uint8Array(envelope[field]);
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      try {
        await service.open(context, { ...envelope, [field]: bytes });
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(VaultError);
        expect(String(error)).toBe("VaultError: Vault operation failed");
        expect((error as Error).cause).toBeUndefined();
      }
    },
  );
  it("rewraps without changing value ciphertext and supports retiring the old KEK", async () => {
    const keys = await keyring();
    const original = await vault(keys).seal(context, plaintext);
    const rotatedKeys = { ...keys, currentVersion: 2 };
    const rotated = await vault(rotatedKeys).rewrap(context, original);
    expect(rotated.keyVersion).toBe(2);
    expect(rotated.ciphertext).toEqual(original.ciphertext);
    expect(rotated.iv).toEqual(original.iv);
    expect(rotated.wrappedDek).not.toEqual(original.wrappedDek);
    expect(rotated.wrapIv).not.toEqual(original.wrapIv);
    const retired = vault({
      currentVersion: 2,
      get: async (version) => {
        if (version !== 2) throw new Error("retired");
        return keys.get(version);
      },
    });
    expect(await retired.open(context, rotated)).toEqual(plaintext);
    await expect(retired.open(context, original)).rejects.toThrow(VaultError);
    await expect(
      retired.open(context, { ...original, keyVersion: 2 }),
    ).rejects.toThrow(VaultError);
  });
  it("rejects rewrapping to an older KEK version", async () => {
    const keys = await keyring();
    const envelope = await vault({ ...keys, currentVersion: 2 }).seal(
      context,
      plaintext,
    );
    await expect(vault(keys).rewrap(context, envelope)).rejects.toThrow(
      VaultError,
    );
  });
  it("fails closed for missing, weak, extractable and invalid-version keys", async () => {
    const strong = await key();
    const weak = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 128 },
      false,
      ["encrypt", "decrypt"],
    );
    const extractable = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"],
    );
    for (const keys of [
      { currentVersion: 0, get: async () => strong },
      { currentVersion: 1, get: async () => weak },
      { currentVersion: 1, get: async () => extractable },
      {
        currentVersion: 1,
        get: async () => {
          throw new Error("fake-sensitive-provider-detail");
        },
      },
    ])
      await expect(vault(keys).seal(context, plaintext)).rejects.toThrow(
        "Vault operation failed",
      );
    const service = vault(await keyring());
    const envelope: Envelope = await service.seal(context, plaintext);
    await expect(
      service.open(context, { ...envelope, iv: new Uint8Array(8) }),
    ).rejects.toThrow(VaultError);
    await expect(
      service.seal({ ...context, field: "" }, plaintext),
    ).rejects.toThrow(VaultError);
  });
});

describe("workspace MAC keys", () => {
  const mac = async (key: CryptoKey) =>
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("input")),
    ).join(",");
  it("are stable, and separate by workspace, purpose and KEK version", async () => {
    const keys = await keyring();
    const first = await workspaceMacKey(keys, "workspace-a", "arguments");
    expect(first.extractable).toBe(false);
    const macs = await Promise.all(
      [
        first,
        await workspaceMacKey(keys, "workspace-b", "arguments"),
        await workspaceMacKey(keys, "workspace-a", "other"),
        await workspaceMacKey(
          { ...keys, currentVersion: 2 },
          "workspace-a",
          "arguments",
        ),
      ].map(mac),
    );
    expect(new Set(macs).size).toBe(4);
    expect(
      await mac(await workspaceMacKey(keys, "workspace-a", "arguments")),
    ).toBe(macs[0]);
  });
  it("fail closed without a usable KEK or label", async () => {
    const keys = await keyring();
    await expect(
      workspaceMacKey({ ...keys, currentVersion: 3 }, "workspace-a", "x"),
    ).rejects.toThrow(VaultError);
    await expect(workspaceMacKey(keys, "", "x")).rejects.toThrow(VaultError);
  });
});
