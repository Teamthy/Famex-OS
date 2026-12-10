/**
 * Purpose-derived keys.
 *
 * AUTH_SECRET signs the session JWT. It used to ALSO be the MFA-secret
 * encryption key, the offline-packet signing key and the shared secret
 * middleware POSTed to the forensics endpoint on every denied request — so one
 * leak (a proxy log line, say) was a leak of every one of those at once.
 *
 * Each purpose now gets its own key, derived from AUTH_SECRET with HKDF-SHA256
 * and a purpose label. Knowing one derived key reveals nothing about the
 * others or about AUTH_SECRET itself. Session signing deliberately stays on
 * the raw secret: changing it would sign every user out.
 *
 * Node-only (uses node:crypto). Middleware needs the internal-event secret in
 * the edge runtime; lib/internal-event-secret.ts derives the SAME value with
 * Web Crypto, and tests/lib/derived-keys.test.ts pins that the two agree.
 */
import { hkdfSync } from "node:crypto";

/** HKDF `info` labels. Changing one invalidates everything made with it. */
export const KEY_PURPOSE = {
  internalEvent: "famex-os:internal-event:v1",
  mfaSecret: "famex-os:mfa-secret-encryption:v1",
  offlinePacket: "famex-os:offline-packet-signing:v1",
} as const;

export type KeyPurpose = (typeof KEY_PURPOSE)[keyof typeof KEY_PURPOSE];

function authSecret(): string {
  const value = process.env.AUTH_SECRET;
  if (!value || value.length < 32) {
    throw new Error("AUTH_SECRET must be at least 32 characters.");
  }
  return value;
}

/** 32 bytes derived from AUTH_SECRET for one purpose. Throws if it is unusable. */
export function deriveKey(purpose: KeyPurpose): Buffer {
  return Buffer.from(hkdfSync("sha256", authSecret(), new Uint8Array(0), purpose, 32));
}

/**
 * The shared secret between middleware and /api/internal/security-event.
 * INTERNAL_EVENT_SECRET when the operator set one (16+ chars), otherwise a
 * value derived from AUTH_SECRET — never AUTH_SECRET itself.
 */
export function internalEventSecret(): string | null {
  const configured = process.env.INTERNAL_EVENT_SECRET;
  if (configured && configured.length >= 16) return configured;
  try {
    return deriveKey(KEY_PURPOSE.internalEvent).toString("hex");
  } catch {
    return null;
  }
}
