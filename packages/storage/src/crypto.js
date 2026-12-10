// Versioned AES-256-GCM key ring for provider credentials. Web Crypto only (no node:* imports, no Buffer).
// GORI_ENCRYPTION_KEYS is a comma-separated list of `id:base64key`; the first entry encrypts new data.

export class CredentialUnavailableError extends Error {
  constructor(keyId) {
    super('Stored credentials cannot be decrypted');
    this.name = 'CredentialUnavailableError';
    this.keyId = keyId;
  }
}

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBytes(base64) {
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function generateKey() {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

// Errors name the entry by position and never include key material.
export async function parseKeyRing(spec) {
  const entries = String(spec ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length)
    throw new TypeError(
      'GORI_ENCRYPTION_KEYS must contain at least one id:key entry',
    );
  const keys = new Map();
  for (const [index, entry] of entries.entries()) {
    const position = `entry ${index + 1}`;
    const separator = entry.indexOf(':');
    const id = separator === -1 ? '' : entry.slice(0, separator);
    if (!ID.test(id))
      throw new TypeError(
        `GORI_ENCRYPTION_KEYS ${position} must look like id:base64key with an id of 1–32 letters, digits, _ or -`,
      );
    if (keys.has(id))
      throw new TypeError(
        `GORI_ENCRYPTION_KEYS ${position} repeats an earlier key id`,
      );
    let bytes;
    try {
      bytes = toBytes(entry.slice(separator + 1));
    } catch {
      throw new TypeError(
        `GORI_ENCRYPTION_KEYS ${position} is not valid base64`,
      );
    }
    if (bytes.length !== 32)
      throw new TypeError(
        `GORI_ENCRYPTION_KEYS ${position} must decode to exactly 32 bytes`,
      );
    keys.set(
      id,
      await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
        'encrypt',
        'decrypt',
      ]),
    );
  }
  const primaryKeyId = entries[0].slice(0, entries[0].indexOf(':'));
  return {
    primaryKeyId,
    async encrypt(plaintext, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
          keys.get(primaryKeyId),
          encoder.encode(plaintext),
        ),
      );
      const out = new Uint8Array(iv.length + sealed.length);
      out.set(iv);
      out.set(sealed, iv.length);
      return { keyId: primaryKeyId, ciphertext: toBase64(out) };
    },
    async decrypt({ keyId, ciphertext }, aad) {
      try {
        const key = keys.get(keyId);
        if (!key) throw new Error('unknown key');
        const bytes = toBytes(ciphertext);
        const plain = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: bytes.slice(0, 12),
            additionalData: encoder.encode(aad),
          },
          key,
          bytes.slice(12),
        );
        return decoder.decode(plain);
      } catch {
        throw new CredentialUnavailableError(keyId);
      }
    },
  };
}
