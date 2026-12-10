import { jwtVerify } from "jose";
import { resolveSiteUrl } from "@/lib/site-url";
import { NextRequest, NextResponse } from "next/server";
import { resolveAllowedOrigin } from "@/lib/cors";
import { buildContentSecurityPolicy, storageUploadOrigin } from "@/lib/csp";
import { mustCompletePasswordChange, PASSWORD_CHANGE_REQUIRED } from "@/lib/password-gate";
import { canRoleEnterPath, homeFor } from "@/lib/rbac/entitlements";
import { edgeInternalEventSecret } from "@/lib/internal-event-secret";
import { clientIpFromHeaders } from "@/lib/requests";
import { crossSiteWriteRefusal } from "@/lib/origin-check";

const protectedPrefixes = [
  "/super-admin",
  "/admin",
  "/admin-admissions",
  "/teacher",
  "/student",
  "/parent",
  "/change-password",
  "/staff",
];
/**
 * Pages inside a protected prefix that must stay reachable while signed OUT.
 *
 * /staff/activate is the one an invited teacher opens from their email. Their
 * account does not exist yet — it is CREATED by activation — so bouncing them
 * to /login was an unescapable loop: no account to log in with, and the only
 * page that would create one sat behind the login. Staff onboarding could
 * never complete.
 */
const publicPaths = ["/staff/activate"];
const encoder = new TextEncoder();

/**
 * Where a denied role is bounced to. B-06: this used to be a hand-written
 * 8-role map that sent PROPRIETOR/PRINCIPAL/VICE_PRINCIPAL/LIBRARIAN/NURSE to
 * /student/dashboard — a workspace that then denied them too, forever. The
 * matrix in lib/rbac/entitlements.ts is now the only place this is decided,
 * and every role's `home` sits inside an area the role may enter, so a
 * bounce always terminates.
 */
function destinationFor(role: string) {
  return homeFor(role);
}

/**
 * Budget for denial logging.
 *
 * Every denied request used to cost a fetch and a database row, and anyone can
 * cause a denial by requesting /admin without a cookie — an unauthenticated
 * way to write to the database as fast as you can send requests. Each client
 * IP now gets a small allowance per minute, under a ceiling for the instance
 * as a whole. Per instance and in memory: this bounds the write rate, it is
 * not a ledger, and dropping a log line is the correct failure.
 */
const DENIAL_LOG_WINDOW_MS = 60_000;
const DENIAL_LOG_PER_IP = 5;
const DENIAL_LOG_GLOBAL = 120;
const DENIAL_LOG_MAX_KEYS = 5_000;
const denialLogWindow = { resetAt: 0, total: 0, perIp: new Map<string, number>() };

function denialLogAllowed(ip: string, now = Date.now()): boolean {
  if (now > denialLogWindow.resetAt) {
    denialLogWindow.resetAt = now + DENIAL_LOG_WINDOW_MS;
    denialLogWindow.total = 0;
    denialLogWindow.perIp.clear();
  }
  if (denialLogWindow.total >= DENIAL_LOG_GLOBAL) return false;
  const used = denialLogWindow.perIp.get(ip) ?? 0;
  if (used >= DENIAL_LOG_PER_IP) return false;
  if (used === 0 && denialLogWindow.perIp.size >= DENIAL_LOG_MAX_KEYS) return false;
  denialLogWindow.perIp.set(ip, used + 1);
  denialLogWindow.total += 1;
  return true;
}

/**
 * Logs an auth denial to the security forensics endpoint (fire-and-forget).
 * This gives administrators visibility into who is being denied and why.
 *
 * The shared secret is INTERNAL_EVENT_SECRET, or a key derived from
 * AUTH_SECRET for this one purpose — never AUTH_SECRET itself. This request
 * travels to the public site URL; the session-signing key must not ride on it.
 */
function logDenial(
  eventType: string,
  pathname: string,
  email: string | undefined,
  reason: string,
  ip: string,
) {
  if (!denialLogAllowed(ip)) return;
  // Fire-and-forget POST to our forensics API.
  // We don't await because middleware must return quickly.
  const baseUrl = resolveSiteUrl() || "http://localhost:3000";
  void edgeInternalEventSecret()
    .then((internalSecret) => {
      if (!internalSecret) return;
      return fetch(`${baseUrl}/api/internal/security-event`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-secret": internalSecret,
        },
        body: JSON.stringify({
          eventType,
          targetPath: pathname,
          userEmail: email,
          reason,
          ipAddress: ip,
        }),
      });
    })
    .catch(() => {
      /* swallow — middleware must not block on logging */
    });
}

/**
 * Does this request's session still owe a password change?
 *
 * Shares the secret and the algorithm with the page gate below rather than
 * importing lib/session.ts, which pulls Prisma and `next/headers` into the edge
 * bundle. Any failure to read the token answers "no": this gate must never be
 * the thing that locks a legitimate user out of signing in.
 */
async function pendingPasswordChange(request: NextRequest): Promise<boolean> {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) return false;
  // Both transports lib/session.ts accepts. The cookie alone left the gate
  // open to anyone who sent the same token as `Authorization: Bearer` — which
  // is exactly what the mobile app does. (lib/session.ts re-checks the flag
  // against the database on every request; this is the fast, friendly 403.)
  const authorization = request.headers.get("authorization") || "";
  const bearer = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";
  const tokens = [request.cookies.get("fis_session")?.value, bearer].filter(
    (token): token is string => Boolean(token),
  );
  for (const token of tokens) {
    try {
      const { payload } = await jwtVerify(token, encoder.encode(secret));
      if (payload.mustChangePassword === true) return true;
    } catch {
      // Not a readable session token — the auth layer's problem, not this gate's.
    }
  }
  return false;
}

/**
 * Stamp the resolved CORS headers onto a response.
 *
 * This MUST be applied to the real response, not only to the preflight.
 * A browser re-checks Access-Control-Allow-Origin on every single response;
 * passing the preflight buys nothing if the actual POST comes back carrying a
 * different origin. That mismatch was the "Failed to fetch" login bug — the
 * preflight said `http://localhost:8081` while a static header block in
 * next.config.ts stamped `https://fis.example.edu.ng` onto the POST.
 */
function applyCors(response: NextResponse, request: NextRequest): NextResponse {
  const origin = resolveAllowedOrigin(request.headers.get("origin"));
  response.headers.set("Access-Control-Allow-Origin", origin);
  if (origin !== "*") {
    response.headers.set("Access-Control-Allow-Credentials", "true");
  }
  // Responses vary by Origin, so caches (and Vercel's CDN) must not serve one
  // caller's allow-origin to another.
  response.headers.append("Vary", "Origin");
  return response;
}

async function routeRequest(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const method = request.method;
  const isApi = pathname.startsWith("/api/");

  // ── CORS preflight for API routes ──
  // Native mobile ignores CORS; this serves browser cross-origin callers
  // (e.g. the Expo web build, or a future custom-domain web app).
  if (isApi && method === "OPTIONS") {
    const preflight = new NextResponse(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type,Authorization,x-idempotency-key,idempotency-key",
        "Access-Control-Max-Age": "86400",
      },
    });
    return applyCors(preflight, request);
  }

  // Every API response that passes through here needs the CORS headers,
  // because next.config.ts no longer supplies them. `/api/auth/login` lands on
  // this line — it is not a protected prefix — so this is the branch the
  // mobile login actually returns through.
  // ── Cross-site write guard (CSRF) ──
  // The session cookie is SameSite=Lax, which browsers honour — but one
  // attribute is a thin defence for an endpoint that moves money or marks.
  // A state-changing API request that a browser says came from another site
  // is refused here, before any handler runs.
  if (isApi) {
    const refusal = crossSiteWriteRefusal({
      method,
      pathname,
      origin: request.headers.get("origin"),
      host: request.headers.get("x-forwarded-host") || request.headers.get("host"),
      secFetchSite: request.headers.get("sec-fetch-site"),
      authorization: request.headers.get("authorization"),
      allowedOrigin: resolveAllowedOrigin(request.headers.get("origin")),
    });
    if (refusal) {
      return applyCors(NextResponse.json(refusal, { status: 403 }), request);
    }
  }

  if (publicPaths.some((path) => pathname.startsWith(path))) {
    return isApi ? applyCors(NextResponse.next(), request) : NextResponse.next();
  }

  /**
   * The password-change gate, for API routes.
   *
   * Pages have been gated for a while (below). The API was not: `/api/admin/…`
   * does not start with `/admin`, so a session carrying a temporary password
   * walked straight past — the portal UI was blocked while every endpoint
   * behind it answered normally, which is the opposite of a gate.
   *
   * Done HERE, before the protected-prefix check, because this is the only
   * point both kinds of route pass through.
   */
  if (isApi) {
    const pending = await pendingPasswordChange(request);
    if (pending && mustCompletePasswordChange(pathname)) {
      return applyCors(NextResponse.json(PASSWORD_CHANGE_REQUIRED, { status: 403 }), request);
    }
  }

  if (!protectedPrefixes.some((prefix) => pathname.startsWith(prefix))) {
    return isApi ? applyCors(NextResponse.next(), request) : NextResponse.next();
  }

  const token = request.cookies.get("fis_session")?.value;
  const secret = process.env.AUTH_SECRET;
  const ip = clientIpFromHeaders(request.headers);

  if (!token || !secret || secret.length < 32) {
    logDenial("AUTH_DENIED_SESSION_INVALID", pathname, undefined, "No valid session cookie.", ip);
    return redirectToLogin(request);
  }

  try {
    const { payload } = await jwtVerify(token, encoder.encode(secret));
    const role = typeof payload.role === "string" ? payload.role : "";
    const email = typeof payload.email === "string" ? payload.email : undefined;

    if (payload.mustChangePassword === true && pathname !== "/change-password") {
      return NextResponse.redirect(new URL("/change-password", request.url));
    }

    // B-06: the role × area allow-list is the entitlement matrix, not a
    // hand-written copy here. `/change-password` stays open to every role —
    // it is the page the password gate sends people to.
    const changePasswordPath = pathname.startsWith("/change-password");
    const allowed = changePasswordPath || canRoleEnterPath(role, pathname);

    if (!allowed) {
      logDenial(
        "AUTH_DENIED_INSUFFICIENT_ROLE",
        pathname,
        email,
        `Role ${role} cannot access ${pathname}.`,
        ip,
      );
      return NextResponse.redirect(new URL(destinationFor(role), request.url));
    }
    return NextResponse.next();
  } catch {
    logDenial("AUTH_DENIED_SESSION_EXPIRED", pathname, undefined, "JWT verification failed.", ip);
    return redirectToLogin(request);
  }
}

function redirectToLogin(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const url = new URL("/login", request.url);
  url.searchParams.set("next", pathname);
  return NextResponse.redirect(url);
}

/**
 * Every response carries the Content-Security-Policy. It is built here, per request,
 * because the admissions upload origin comes from runtime settings.
 */
export async function middleware(request: NextRequest) {
  const response = await routeRequest(request);
  response.headers.set(
    "Content-Security-Policy",
    buildContentSecurityPolicy({
      isProduction: process.env.NODE_ENV === "production",
      plausible: Boolean(process.env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN),
      storageOrigin: storageUploadOrigin(process.env),
    }),
  );
  return response;
}

export const config = {
  matcher: [
    // Every page and API route. Only build assets and image optimisation are skipped.
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
