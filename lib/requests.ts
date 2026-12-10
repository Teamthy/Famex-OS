import type { NextRequest } from "next/server";

/**
 * Client IP resolution.
 *
 * `X-Forwarded-For` is a list each proxy APPENDS to: `client, proxy1, proxy2`.
 * Only the entries added by proxies we run are trustworthy — everything to the
 * left of them is whatever the caller chose to send. This used to read the
 * LEFTMOST entry, so anyone could pick their own "IP" per request and walk
 * straight past every IP-keyed rate limit (login, password reset, admissions).
 *
 * TRUSTED_PROXY_HOPS is how many proxies sit between the internet and this
 * app; the client is the entry that many places from the RIGHT. The default
 * of 1 fits the shipped topologies (Vercel, and Caddy on OCI — both hand the
 * app a list whose last entry is the address they saw). Put a CDN in front as
 * well and it must be 2, or every visitor shares the CDN's address.
 *
 * CLIENT_IP_HEADER names a header the platform itself sets and strips from
 * inbound requests (e.g. `cf-connecting-ip`, `x-vercel-forwarded-for`). When
 * configured it wins — it is a single value and cannot be appended to.
 */
const MAX_IP_LENGTH = 64;

function cleanIp(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > MAX_IP_LENGTH) return null;
  return trimmed;
}

export function trustedProxyHops(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.TRUSTED_PROXY_HOPS ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 1;
}

export function clientIpFromHeaders(
  headers: { get(_name: string): string | null },
  env: Record<string, string | undefined> = process.env,
): string {
  const platformHeader = env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (platformHeader) {
    // A platform header may itself be a list (x-vercel-forwarded-for); its
    // first entry is the platform's own view of the client.
    const fromPlatform = cleanIp(headers.get(platformHeader)?.split(",")[0]);
    if (fromPlatform) return fromPlatform;
  }

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const chain = forwarded
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    // Fewer entries than trusted hops means a proxy is missing from the path;
    // the leftmost entry is then the furthest back anything trusted can vouch.
    const index = Math.max(0, chain.length - trustedProxyHops(env));
    const candidate = cleanIp(chain[index]);
    if (candidate) return candidate;
  }
  return cleanIp(headers.get("x-real-ip")) || "unknown";
}

export function getClientIp(request: Request | NextRequest) {
  return clientIpFromHeaders(request.headers);
}

export function jsonNoStore<T>(body: T, init?: ResponseInit) {
  return Response.json(body, {
    ...init,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      ...(init?.headers || {}),
    },
  });
}
