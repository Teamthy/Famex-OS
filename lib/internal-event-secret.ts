/**
 * Edge-safe twin of `internalEventSecret()` in lib/derived-keys.ts.
 *
 * Middleware cannot import node:crypto, so this derives the same HKDF-SHA256
 * value with Web Crypto. Keep the label and the encoding identical to the
 * Node version — tests/lib/derived-keys.test.ts fails if they drift, because a
 * mismatch silently turns every denial log into a 403.
 */
const INTERNAL_EVENT_INFO = "famex-os:internal-event:v1";

const encoder = new TextEncoder();
let cached: { source: string; value: string } | null = null;

export async function edgeInternalEventSecret(
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const configured = env.INTERNAL_EVENT_SECRET;
  if (configured && configured.length >= 16) return configured;

  const authSecret = env.AUTH_SECRET;
  if (!authSecret || authSecret.length < 32) return null;
  if (cached?.source === authSecret) return cached.value;

  const material = await crypto.subtle.importKey("raw", encoder.encode(authSecret), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode(INTERNAL_EVENT_INFO),
    },
    material,
    256,
  );
  const value = [...new Uint8Array(bits)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  cached = { source: authSecret, value };
  return value;
}
