/**
 * Cross-site write guard, as a pure function so middleware stays small and the
 * rules can be unit-tested without a request.
 *
 * A browser attaches `Origin` to every cross-origin request and to every
 * same-origin POST/PUT/PATCH/DELETE, and page script cannot forge it. So for a
 * state-changing API request:
 *
 *   • Origin present → it must be this site (same host), or an origin on the
 *     CORS allowlist (NEXT_PUBLIC_SITE_URL + CORS_EXTRA_ORIGINS).
 *   • Origin absent → not a browser form/fetch from another site. That is the
 *     mobile app, the Paystack and WhatsApp webhooks, the cron sidecar, curl.
 *     Allowed — unless the browser says outright that it is cross-site
 *     (`Sec-Fetch-Site: cross-site`).
 *   • `Authorization: Bearer` → allowed. A bearer token is not an ambient
 *     credential: another site cannot make a browser attach it.
 *
 * Webhooks are exempt by path as well. They authenticate with a provider
 * signature, and a provider's headers are not ours to make assumptions about.
 */
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Provider webhooks, authenticated by signature. The jobs and internal routes
 * are deliberately NOT here: their callers send no Origin (so they pass), and
 * the jobs route also accepts an admin cookie, which is exactly what this
 * guard exists to protect.
 */
const EXEMPT_PREFIXES = ["/api/payments/paystack/webhook", "/api/webhooks/"];

export const CROSS_SITE_REQUEST_REFUSED = {
  error: "This request came from another site and was refused.",
  code: "CROSS_SITE_REQUEST",
} as const;

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

function isLoopback(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

export function crossSiteWriteRefusal(input: {
  method: string;
  pathname: string;
  origin: string | null;
  /** The host the request was addressed to (Host / X-Forwarded-Host). */
  host: string | null;
  secFetchSite: string | null;
  authorization: string | null;
  /** What lib/cors.ts resolved for this Origin; equals `origin` when allowlisted. */
  allowedOrigin: string;
  isProduction?: boolean;
}): typeof CROSS_SITE_REQUEST_REFUSED | null {
  if (!UNSAFE_METHODS.has(input.method.toUpperCase())) return null;
  if (EXEMPT_PREFIXES.some((prefix) => input.pathname.startsWith(prefix))) return null;
  if ((input.authorization || "").toLowerCase().startsWith("bearer ")) return null;

  const origin = input.origin?.trim();
  if (!origin) {
    return input.secFetchSite?.toLowerCase() === "cross-site" ? CROSS_SITE_REQUEST_REFUSED : null;
  }

  // Same origin: the page that sent this is served by the host it is calling.
  const originHost = hostOf(origin);
  const requestHost = input.host?.split(",")[0]?.trim().toLowerCase() || null;
  if (originHost && requestHost && originHost === requestHost) return null;

  // An origin the deployment explicitly trusts (exact match, see lib/cors.ts).
  if (input.allowedOrigin === origin) return null;

  // Local development: the Expo web build and Metro's proxy live on other
  // localhost ports. Never in production.
  const isProduction = input.isProduction ?? process.env.NODE_ENV === "production";
  if (!isProduction && isLoopback(origin)) return null;

  return CROSS_SITE_REQUEST_REFUSED;
}
