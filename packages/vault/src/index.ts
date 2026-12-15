/** AES-256-GCM envelope encryption. No plaintext, key material or crypto errors escape. */
export interface SecretContext {
  readonly workspaceId: string;
  readonly serverId: string;
  readonly field: string;
}
export interface Envelope {
  readonly ciphertext: Uint8Array<ArrayBuffer>;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly wrappedDek: Uint8Array<ArrayBuffer>;
  readonly wrapIv: Uint8Array<ArrayBuffer>;
  readonly keyVersion: number;
}
export interface Keyring {
  readonly currentVersion: number;
  /** Non-extractable AES-GCM key loaded from a Worker secret, never from the database. */
  get(version: number): Promise<CryptoKey>;
}
export class VaultError extends Error {
  constructor() {
    super("Vault operation failed");
    this.name = "VaultError";
  }
}
const encoder = new TextEncoder();
function aad(
  context: SecretContext,
  purpose: "value" | "dek",
  version?: number,
): Uint8Array<ArrayBuffer> {
  if (!context.workspaceId || !context.serverId || !context.field)
    throw new VaultError();
  // A fixed-position tuple of strings and an integer needs no canonicalization.
  return encoder.encode(
    JSON.stringify([
      "toolyard-vault-v1",
      purpose,
      context.workspaceId,
      context.serverId,
      context.field,
      version ?? null,
    ]),
  );
}
function iv(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(12));
}
async function kek(keys: Keyring, version: number): Promise<CryptoKey> {
  if (!Number.isSafeInteger(version) || version < 1) throw new VaultError();
  const key = await keys.get(version);
  const algorithm = key.algorithm as AesKeyAlgorithm;
  if (
    key.type !== "secret" ||
    algorithm.name !== "AES-GCM" ||
    algorithm.length !== 256 ||
    key.extractable
  )
    throw new VaultError();
  return key;
}
async function encrypt(
  key: CryptoKey,
  value: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  additionalData: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData, tagLength: 128 },
      key,
      value,
    ),
  );
}
async function decrypt(
  key: CryptoKey,
  value: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  additionalData: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (nonce.byteLength !== 12) throw new VaultError();
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData, tagLength: 128 },
      key,
      value,
    ),
  );
}
async function importDek(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
/** A non-extractable HMAC-SHA-256 key for one workspace and purpose, so a stored
 * digest can't be matched by guessing its input. The KEK acts as a PRF: the key is its
 * AES-GCM keystream for a nonce fixed by the label, and is never stored or returned.
 * It changes when `currentVersion` does, so digests compare only within one KEK version.
 */
export async function workspaceMacKey(
  keys: Keyring,
  workspaceId: string,
  purpose: string,
): Promise<CryptoKey> {
  if (!workspaceId || !purpose) throw new VaultError();
  let raw: Uint8Array<ArrayBuffer> | undefined;
  try {
    const label = encoder.encode(
      JSON.stringify(["toolyard-mac-v1", purpose, workspaceId]),
    );
    const nonce = new Uint8Array(
      await crypto.subtle.digest("SHA-256", label),
    ).slice(0, 12);
    raw = (
      await encrypt(
        await kek(keys, keys.currentVersion),
        new Uint8Array(32),
        nonce,
        label,
      )
    ).slice(0, 32);
    return await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new VaultError();
  } finally {
    raw?.fill(0);
  }
}
export function vault(keys: Keyring) {
  return {
    async seal(
      context: SecretContext,
      plaintext: Uint8Array<ArrayBuffer>,
    ): Promise<Envelope> {
      const rawDek = crypto.getRandomValues(new Uint8Array(32));
      try {
        const keyVersion = keys.currentVersion;
        const wrappingKey = await kek(keys, keyVersion);
        const dek = await importDek(rawDek);
        const valueIv = iv();
        const wrapIv = iv();
        return {
          ciphertext: await encrypt(
            dek,
            plaintext,
            valueIv,
            aad(context, "value"),
          ),
          iv: valueIv,
          wrappedDek: await encrypt(
            wrappingKey,
            rawDek,
            wrapIv,
            aad(context, "dek", keyVersion),
          ),
          wrapIv,
          keyVersion,
        };
      } catch {
        throw new VaultError();
      } finally {
        rawDek.fill(0);
      }
    },
    async open(
      context: SecretContext,
      envelope: Envelope,
    ): Promise<Uint8Array<ArrayBuffer>> {
      let rawDek: Uint8Array<ArrayBuffer> | undefined;
      try {
        rawDek = await decrypt(
          await kek(keys, envelope.keyVersion),
          envelope.wrappedDek,
          envelope.wrapIv,
          aad(context, "dek", envelope.keyVersion),
        );
        return await decrypt(
          await importDek(rawDek),
          envelope.ciphertext,
          envelope.iv,
          aad(context, "value"),
        );
      } catch {
        throw new VaultError();
      } finally {
        rawDek?.fill(0);
      }
    },
    /** Rotation decrypts only the DEK; value ciphertext and IV remain byte-for-byte unchanged. */
    async rewrap(
      context: SecretContext,
      envelope: Envelope,
    ): Promise<Envelope> {
      let rawDek: Uint8Array<ArrayBuffer> | undefined;
      try {
        const keyVersion = keys.currentVersion;
        if (keyVersion < envelope.keyVersion) throw new VaultError();
        rawDek = await decrypt(
          await kek(keys, envelope.keyVersion),
          envelope.wrappedDek,
          envelope.wrapIv,
          aad(context, "dek", envelope.keyVersion),
        );
        const wrapIv = iv();
        const wrappedDek = await encrypt(
          await kek(keys, keyVersion),
          rawDek,
          wrapIv,
          aad(context, "dek", keyVersion),
        );
        return { ...envelope, wrappedDek, wrapIv, keyVersion };
      } catch {
        throw new VaultError();
      } finally {
        rawDek?.fill(0);
      }
    },
  };
}
