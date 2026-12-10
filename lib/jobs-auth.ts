import { timingSafeEqual } from "crypto";

/**
 * Shared-secret check for scheduler-invoked job routes.
 *
 * The scheduler presents `Authorization: Bearer <JOBS_SECRET|CRON_SECRET>`.
 * Vercel Cron sends exactly that with CRON_SECRET; the compose sidecars and
 * the OCI systemd unit send it with JOBS_SECRET.
 *
 * The comparison is constant-time. A plain `===` against the expected header
 * returns as soon as a character differs, which is a (slow, but real) way to
 * recover the secret one character at a time.
 */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function hasJobsSecret(
  authorizationHeader: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const header = authorizationHeader || "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  const presented = header.slice(7).trim();
  if (!presented) return false;
  const accepted = [env.JOBS_SECRET, env.CRON_SECRET].filter(
    (secret): secret is string => typeof secret === "string" && secret.length >= 16,
  );
  // Compare against every accepted secret (no early exit on the first match).
  let matched = false;
  for (const secret of accepted) {
    if (safeEqual(presented, secret)) matched = true;
  }
  return matched;
}
