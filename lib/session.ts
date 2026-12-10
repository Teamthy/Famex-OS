import { SignJWT, jwtVerify } from "jose";
import { cookies, headers } from "next/headers";
import type { UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { NextResponse } from "next/server";
import { MFA_REQUIRED_ROLES, roleIn, roleMatches } from "@/lib/roles";

export const SESSION_COOKIE = "fis_session";

/**
 * Session lifetime.
 *
 * The JWT and the cookie both expire after this, and there is deliberately no
 * refresh-token rotation. That is safe here because authorisation is NOT
 * delegated to the token's expiry: every protected route calls `requireRole` /
 * `checkRole`, which look the user up in the database on every request and
 * reject them if `isActive` is false, `isSuspended` is true, or `tokenVersion`
 * is newer than the one in the JWT (see revokeAllSessions). So a suspended or
 * revoked account is locked out within one request no matter how long the JWT
 * lives.
 *
 * The only thing the 8-hour expiry used to buy us was forcing a re-login every
 * day — which is exactly the friction this app should not have: parents and
 * teachers open the mobile app and web portal daily, and the audit flagged the
 * daily re-login as the top UX papercut. With DB-backed revocation in place,
 * a longer lifetime is a pure UX win with no revocation gap, so sessions now
 * last 30 days for an active user.
 */
export const SESSION_TTL_JOSE = "30d";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

const encoder = new TextEncoder();

function secret() {
  const value = process.env.AUTH_SECRET;
  if (!value || value.length < 32) throw new Error("AUTH_SECRET must be at least 32 characters.");
  return encoder.encode(value);
}

export type SessionUser = {
  id: string;
  schoolId: string;
  role: UserRole;
  name: string;
  email: string;
  mustChangePassword?: boolean;
  tokenVersion?: number;
};

export async function signSession(user: SessionUser & { tokenVersion?: number }) {
  const claims: Record<string, unknown> = {
    schoolId: user.schoolId,
    role: user.role,
    name: user.name,
    email: user.email,
    mustChangePassword: Boolean(user.mustChangePassword),
    tokenVersion: user.tokenVersion ?? 0,
  };

  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(SESSION_TTL_JOSE)
    .sign(secret());
}

/**
 * MFA challenge token (B): issued after a CORRECT password when the account
 * has a second factor enrolled. It is deliberately NOT a session — it
 * carries no role/school claims, lives for five minutes, and the only
 * consumer is POST /api/auth/mfa/verify, which exchanges it (plus a valid
 * TOTP/recovery code) for a real session. verifySession() rejects it
 * because the session claims are absent.
 */
export async function signMfaChallenge(userId: string) {
  return new SignJWT({ purpose: "mfa" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(secret());
}

export async function verifyMfaChallenge(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secret());
    if (!payload.sub || payload.purpose !== "mfa") return null;
    return payload.sub;
  } catch {
    return null;
  }
}

export async function verifySession(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, secret());
    if (
      !payload.sub ||
      typeof payload.schoolId !== "string" ||
      typeof payload.role !== "string" ||
      typeof payload.name !== "string" ||
      typeof payload.email !== "string"
    )
      return null;
    return {
      id: payload.sub,
      schoolId: payload.schoolId,
      role: payload.role as UserRole,
      name: payload.name,
      email: payload.email,
      mustChangePassword: payload.mustChangePassword === true,
      tokenVersion: typeof payload.tokenVersion === "number" ? payload.tokenVersion : 0,
    };
  } catch {
    return null;
  }
}

export async function getRawSession() {
  // 1) Web browser sessions — signed cookie
  const cookieToken = (await cookies()).get(SESSION_COOKIE)?.value;
  if (cookieToken) {
    const session = await verifySession(cookieToken);
    if (session) return session;
  }
  // 2) Mobile / API clients — Authorization: Bearer (same JWT, different transport)
  const authHeader = (await headers()).get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      const session = await verifySession(bearer);
      if (session) return session;
    }
  }
  return null;
}

/**
 * Per-call switches for the identity check.
 *
 * `allowPendingPasswordChange` is for the handful of routes a user on a
 * temporary password must still reach: changing the password, signing out, and
 * the session probe the change-password screen reads. Everything else gets the
 * default — refuse.
 */
export type SessionOptions = { allowPendingPasswordChange?: boolean };

type IdentityCheck =
  | { ok: true; user: SessionUser }
  | {
      ok: false;
      reason: Exclude<
        SessionDenial,
        "NO_SESSION" | "BAD_SIGNATURE_OR_EXPIRED" | "WRONG_ROLE" | "IDENTITY_UNVERIFIABLE"
      >;
    };

/**
 * The one place a verified token is checked against the account as it stands
 * NOW. `getSession`/`requireRole` and `checkRole` both go through it, so the
 * enforcement and the diagnostic cannot drift.
 *
 * The role and the password-change flag are read from the database, not from
 * the token. The token lives 30 days; a demoted or offboarded member of staff
 * must lose their old powers on the next request, not next month, and a
 * temporary password must be changed whichever transport (cookie or
 * `Authorization: Bearer`) carries the session.
 *
 * Throws IdentityCheckUnavailableError when the database cannot answer.
 */
async function evaluateIdentity(
  user: SessionUser,
  options: SessionOptions = {},
): Promise<IdentityCheck> {
  let dbUser: {
    role: UserRole;
    tokenVersion: number;
    isActive: boolean;
    isSuspended: boolean;
    mustChangePassword: boolean;
    mfaEnabled: boolean;
    mfaSecretEncrypted: string | null;
  } | null;
  try {
    dbUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: {
        role: true,
        tokenVersion: true,
        isActive: true,
        isSuspended: true,
        mustChangePassword: true,
        mfaEnabled: true,
        mfaSecretEncrypted: true,
      },
    });
  } catch (error) {
    logger.error("Identity state lookup failed — denying request", {
      userId: user.id,
      error: String(error),
    });
    throw new IdentityCheckUnavailableError();
  }
  if (!dbUser) return { ok: false, reason: "USER_NOT_FOUND" };
  if (dbUser.isSuspended) return { ok: false, reason: "USER_SUSPENDED" };
  if (!dbUser.isActive) return { ok: false, reason: "USER_INACTIVE" };
  if (dbUser.tokenVersion > (user.tokenVersion ?? 0))
    return { ok: false, reason: "SESSION_REVOKED" };
  // The database is the authority on the role. `role` is a required column;
  // the token's copy is only a fallback for a row that somehow lacks one.
  const role = dbUser.role ?? user.role;
  // Defence in depth: a legacy/stale token cannot keep using a Super Admin
  // workspace after MFA is removed or misconfigured in the database.
  if (roleIn(role, MFA_REQUIRED_ROLES) && (!dbUser.mfaEnabled || !dbUser.mfaSecretEncrypted)) {
    return { ok: false, reason: "MFA_NOT_ENROLLED" };
  }
  const mustChangePassword = dbUser.mustChangePassword === true;
  if (mustChangePassword && !options.allowPendingPasswordChange) {
    return { ok: false, reason: "PASSWORD_CHANGE_REQUIRED" };
  }
  return { ok: true, user: { ...user, role, mustChangePassword } };
}

async function verifyCurrentSession(
  user: SessionUser,
  options: SessionOptions = {},
): Promise<SessionUser | null> {
  const check = await evaluateIdentity(user, options);
  return check.ok ? check.user : null;
}

/**
 * Default session helper: signature/expiry PLUS current DB account state.
 * Raw JWT reads are intentionally kept behind getRawSession() for diagnostics
 * only, so revoked/suspended accounts are not honoured until JWT expiry.
 */
export async function getSession(options: SessionOptions = {}) {
  const session = await getRawSession();
  if (!session) return null;
  return verifyCurrentSession(session, options);
}

export function sessionCookie(token: string) {
  return {
    name: SESSION_COOKIE,
    value: token,
    options: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax" as const,
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    },
  };
}

/**
 * Validates the session and checks tokenVersion against the database.
 * If the user's tokenVersion in the DB is higher than the one in the JWT,
 * the session has been revoked (e.g. user was suspended or password was reset).
 *
 * This check is lightweight — a single indexed lookup by primary key.
 */
/**
 * Why a session was refused.
 *
 * `requireRole` returns null for six different reasons and the caller answers
 * a bare 401 for all of them, so "the page loads but every button says
 * Unauthorized" is unactionable — you cannot tell an expired cookie from a
 * revoked token from a suspended account without reading the source.
 *
 * `sessionDenialReason()` returns the specific cause. `/api/auth/whoami`
 * surfaces it, and it is written to the response header on a denial so it
 * shows up in the network tab without needing a second request.
 */
export type SessionDenial =
  | "NO_SESSION"
  | "BAD_SIGNATURE_OR_EXPIRED"
  | "WRONG_ROLE"
  | "USER_NOT_FOUND"
  | "USER_INACTIVE"
  | "USER_SUSPENDED"
  | "SESSION_REVOKED"
  // A role that must hold a second factor has none enrolled in the database.
  | "MFA_NOT_ENROLLED"
  // The account is still on a temporary password (read from the database, so
  // it applies to cookie and bearer sessions alike).
  | "PASSWORD_CHANGE_REQUIRED"
  // Not a refusal on the merits: the database could not be reached to confirm
  // identity state. Callers must answer 503, not 401 — see isUnavailable().
  | "IDENTITY_UNVERIFIABLE";

export type SessionCheck =
  { ok: true; user: SessionUser } | { ok: false; reason: SessionDenial; role?: UserRole };

/**
 * The same logic as `requireRole`, but it reports WHY it said no.
 *
 * Kept as one implementation so the diagnostic can never drift from the
 * enforcement — a diagnostic that disagrees with the real check is worse than
 * none, because it sends you looking in the wrong place.
 */
export async function checkRole(allowed: UserRole[]): Promise<SessionCheck> {
  const cookieToken = (await cookies()).get(SESSION_COOKIE)?.value;
  const authHeader = (await headers()).get("authorization") || "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";

  if (!cookieToken && !bearer) return { ok: false, reason: "NO_SESSION" };

  const user = await getRawSession();
  // A token was presented but did not verify: wrong AUTH_SECRET, tampered, or
  // past its token expiry (or an invalid/revoked signature).
  if (!user) return { ok: false, reason: "BAD_SIGNATURE_OR_EXPIRED" };

  // Same account-state check as getSession/requireRole (suspension,
  // revocation, MFA state, pending password change) — and the role that is
  // matched is the database's, not the token's.
  let check: IdentityCheck;
  try {
    check = await evaluateIdentity(user);
  } catch (error) {
    // Matches requireRole: fail CLOSED. This lookup is the ONLY thing that
    // sees suspensions and revocations, so allowing the request through on a
    // database error left a suspended user authorised for the remaining
    // lifetime of their session token. Reported as its own reason so the
    // caller can answer 503 rather than 401.
    if (!(error instanceof IdentityCheckUnavailableError)) throw error;
    return { ok: false, reason: "IDENTITY_UNVERIFIABLE", role: user.role };
  }
  if (!check.ok) return { ok: false, reason: check.reason, role: user.role };

  if (!roleMatches(check.user.role, allowed)) {
    return { ok: false, reason: "WRONG_ROLE", role: check.user.role };
  }

  return { ok: true, user: check.user };
}

/**
 * True when a denial means "we could not check", not "you may not".
 *
 * Lets a route answer 503 for an infrastructure problem while still answering
 * 401 for a genuine authorisation failure, without inspecting the reason
 * string at every call site.
 */
export function isUnavailable(reason: SessionDenial): boolean {
  return reason === "IDENTITY_UNVERIFIABLE";
}

/** Plain-English explanation, safe to show a signed-in staff member. */
export function explainDenial(reason: SessionDenial): string {
  switch (reason) {
    case "NO_SESSION":
      return "No session cookie was sent. Sign in again.";
    case "BAD_SIGNATURE_OR_EXPIRED":
      return "Your session has expired or is no longer valid. Sign in again.";
    case "WRONG_ROLE":
      return "Your role does not have access to this action.";
    case "USER_NOT_FOUND":
      return "Your account no longer exists.";
    case "USER_INACTIVE":
      return "Your account is not active. Ask an administrator to re-enable it.";
    case "USER_SUSPENDED":
      return "Your account is suspended.";
    case "SESSION_REVOKED":
      return "Your session was ended elsewhere — after a password change, role change, or sign-out-everywhere. Sign in again.";
    case "MFA_NOT_ENROLLED":
      return "This account must have two-factor authentication set up before it can be used.";
    case "PASSWORD_CHANGE_REQUIRED":
      return "Set a new password before continuing.";
    case "IDENTITY_UNVERIFIABLE":
      return "We could not confirm your account status just now. This is a temporary problem on our side — please try again in a moment.";
  }
}

/**
 * Thrown when the database cannot confirm a user's current identity state.
 *
 * Distinct from "not authorised" on purpose: the caller should answer 503
 * ("we cannot verify you right now"), not 401 ("you are not allowed"). A 401
 * would tell a legitimate signed-in user their credentials are wrong during a
 * database blip.
 */
export class IdentityCheckUnavailableError extends Error {
  constructor() {
    super("Unable to verify session state.");
    this.name = "IdentityCheckUnavailableError";
  }
}

/**
 * ── Fail CLOSED ────────────────────────────────────────────────────────────
 * This used to swallow database errors and allow the request through, on the
 * reasoning that the JWT signature was still valid. That was wrong: the whole
 * point of the lookup is to catch state the JWT cannot know about — a
 * suspended account, a revoked session, a password reset. Swallowing the error
 * meant a suspended user stayed authorised for up to the remaining session-token lifetime
 * on every route, for as long as the database was unhappy.
 *
 * It now throws IdentityCheckUnavailableError. Routes using requireRoleOr503
 * turn that into a 503; anything else propagates as a 500. Both are correct —
 * neither grants access.
 */
export async function requireRole(allowed: UserRole[]) {
  const user = await getSession();
  if (!user || !roleMatches(user.role, allowed)) return null;
  return user;
}

/**
 * requireRole() wrapped for route handlers: returns either the user, or the
 * NextResponse the handler should return immediately.
 *
 *   const auth = await requireRoleOr503([UserRole.ADMIN]);
 *   if (auth instanceof NextResponse) return auth;
 *   // ...auth is a SessionUser
 *
 * Keeps the 401-vs-503 distinction correct without every handler needing a
 * try/catch around its auth call.
 */
export async function requireRoleOr503(allowed: UserRole[]) {
  try {
    const user = await requireRole(allowed);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return user;
  } catch (error) {
    if (error instanceof IdentityCheckUnavailableError) {
      return NextResponse.json(
        { error: "Service temporarily unavailable. Please try again." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    throw error;
  }
}

/**
 * Increment a user's tokenVersion, invalidating all their existing sessions.
 * Call this on: suspend, password reset, role change, manual "sign out everywhere".
 */
export async function revokeAllSessions(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
  });
}
