import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/requests";
import { sessionCookie, signMfaChallenge, signSession } from "@/lib/session";
import { resolveSchoolForRequest } from "@/lib/school-resolution";
import { recordSecurityEvent, getUserAgent } from "@/lib/forensics";
import { enforceRateLimit, checkRateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { MFA_EXPECTED_ROLES, MFA_REQUIRED_ROLES, roleIn } from "@/lib/roles";

const schema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

// Dummy hash for timing-oracle mitigation — always run bcrypt even when the
// account doesn't exist, so response time does not say whether it does.
//
// The previous value was a hand-typed string that is not a valid bcrypt hash:
// `bcrypt.compare` rejected it in ~2 ms without doing any work, so an unknown
// email answered a hundred times faster than a known one — the exact oracle
// this exists to close. It is now a real hash at the same cost factor as
// stored passwords (lib/people.ts passwordHash → 12), computed once per
// process. The plaintext is random and discarded; nothing can match it.
const PASSWORD_HASH_COST = 12;
const DUMMY_HASH: Promise<string> = bcrypt.hash(
  randomBytes(24).toString("base64url"),
  PASSWORD_HASH_COST,
);

/**
 * Failure limits, checked before the password and recorded only on a failure:
 *
 *   email+IP, 3 per 15 min     — the brute-force brake for one caller;
 *   email+IP, 10 per day       — backoff for a caller who keeps coming back;
 *   email, 30 per 15 min       — ceiling across all IPs for one account.
 *
 * The strict limit used to be keyed on the email alone. Student logins are
 * guessable, so three bad requests locked a child out — and a short loop locked
 * out a class. Keyed on email+IP, a guesser only locks themselves out.
 */
const FAILURE_LIMITS = [
  { kind: "loginStrict", key: (email: string, ip: string) => `${email}|${ip}` },
  { kind: "loginStrictDaily", key: (email: string, ip: string) => `${email}|${ip}` },
  { kind: "loginEmailCeiling", key: (email: string) => email },
] as const;

async function recordLoginFailure(email: string, ip: string) {
  // AUD-F3: count the failure, not the attempt.
  await Promise.all(
    FAILURE_LIMITS.map((limit) => enforceRateLimit(limit.kind, limit.key(email, ip))),
  );
}

export async function POST(request: NextRequest) {
  const ip = getClientIp(request);
  const ua = getUserAgent(request);

  // ── IP-level rate limit (10 attempts per 15 min) ─────────────
  const ipLimit = await enforceRateLimit("login", ip);
  if (!ipLimit.success) {
    await recordSecurityEvent({
      eventType: "LOGIN_FAILED_BAD_PASSWORD",
      ipAddress: ip,
      userAgent: ua,
      reason: "Rate limited — too many login attempts from this IP.",
    });
    return NextResponse.json(
      { error: "Too many login attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
    );
  }

  try {
    const { email, password } = schema.parse(await request.json());

    // ── Failure limits (see FAILURE_LIMITS) ────────────────────
    // AUD-F3: this used to enforceRateLimit() on every attempt, so three
    // SUCCESSFUL sign-ins locked the account out for 15 minutes. Peek at the
    // budgets without consuming them; only the credential-failure paths below
    // record a failure.
    for (const limit of FAILURE_LIMITS) {
      const peek = await checkRateLimit(limit.kind, limit.key(email, ip));
      if (peek.success) continue;
      await recordSecurityEvent({
        eventType: "LOGIN_FAILED_BAD_PASSWORD",
        userEmail: email,
        ipAddress: ip,
        userAgent: ua,
        reason:
          limit.kind === "loginEmailCeiling"
            ? "Rate limited — too many failed attempts for this email across all addresses."
            : "Rate limited — too many failed attempts for this email from this address.",
      });
      return NextResponse.json(
        { error: "Too many failed attempts for this account. Please try again later." },
        { status: 429, headers: { "Retry-After": String(peek.retryAfterSeconds) } },
      );
    }

    const { school } = await resolveSchoolForRequest(request.headers.get("host"));
    if (!school)
      return NextResponse.json({ error: "Sign-in is temporarily unavailable." }, { status: 503 });
    const user = await prisma.user.findFirst({ where: { email, schoolId: school.id } });

    // ── Timing-oracle mitigation ──────────────────────────────
    // Always run bcrypt compare (real or dummy) so response time
    // is identical whether the account exists or not.
    if (!user) {
      await bcrypt.compare(password, await DUMMY_HASH); // dummy compare
      await recordLoginFailure(email, ip);
      await recordSecurityEvent({
        eventType: "LOGIN_FAILED_ACCOUNT_NOT_FOUND",
        userEmail: email,
        ipAddress: ip,
        userAgent: ua,
        reason: "No account exists for this email.",
      });
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    // ── Account suspended ─────────────────────────────────────
    if (user.isSuspended) {
      await bcrypt.compare(password, user.passwordHash); // real compare for timing parity
      await recordSecurityEvent({
        eventType: "LOGIN_FAILED_SUSPENDED",
        schoolId: user.schoolId,
        userEmail: email,
        userId: user.id,
        ipAddress: ip,
        userAgent: ua,
        reason: "Account is suspended.",
      });
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    // ── Account inactive ──────────────────────────────────────
    if (!user.isActive) {
      await bcrypt.compare(password, user.passwordHash);
      await recordSecurityEvent({
        eventType: "LOGIN_FAILED_INACTIVE",
        schoolId: user.schoolId,
        userEmail: email,
        userId: user.id,
        ipAddress: ip,
        userAgent: ua,
        reason: "Account is deactivated.",
      });
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    // ── Password check ────────────────────────────────────────
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      await recordLoginFailure(email, ip);
      await recordSecurityEvent({
        eventType: "LOGIN_FAILED_BAD_PASSWORD",
        schoolId: user.schoolId,
        userEmail: email,
        userId: user.id,
        ipAddress: ip,
        userAgent: ua,
        reason: "Incorrect password.",
      });
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    // Super Admin is a platform-level operator: unlike roles for whom MFA is
    // currently an expectation, this role must never receive a full session
    // without an enrolled second factor. Provision it through the one-time
    // database bootstrap ceremony; never permit self-service password-only
    // access if the account is misconfigured.
    if (roleIn(user.role, MFA_REQUIRED_ROLES) && (!user.mfaEnabled || !user.mfaSecretEncrypted)) {
      await prisma.auditLog.create({
        data: {
          schoolId: user.schoolId,
          actorUserId: user.id,
          action: "SUPER_ADMIN_LOGIN_BLOCKED_MFA_MISSING",
          entityType: "User",
          entityId: user.id,
          ipAddress: ip,
        },
      });
      return NextResponse.json(
        { error: "This Super Admin account is not MFA-ready. Contact the deployment operator." },
        { status: 403 },
      );
    }

    // ── Second factor (B) ─────────────────────────────────────
    // Password is correct but the account has TOTP enrolled: do NOT issue a
    // session yet. The client exchanges this 5-minute challenge + a valid
    // code at POST /api/auth/mfa/verify for the real session cookie.
    if (user.mfaEnabled && user.mfaSecretEncrypted) {
      const challenge = await signMfaChallenge(user.id);
      await prisma.auditLog.create({
        data: {
          schoolId: user.schoolId,
          actorUserId: user.id,
          action: "USER_MFA_CHALLENGE_ISSUED",
          entityType: "User",
          entityId: user.id,
          ipAddress: ip,
        },
      });
      return NextResponse.json({ mfaRequired: true, challenge });
    }

    // ── Successful login ──────────────────────────────────────
    const token = await signSession({
      id: user.id,
      schoolId: user.schoolId,
      role: user.role,
      name: user.name,
      email: user.email,
      mustChangePassword: user.mustChangePassword,
      tokenVersion: user.tokenVersion,
    });

    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await prisma.auditLog.create({
      data: {
        schoolId: user.schoolId,
        actorUserId: user.id,
        action: "USER_SIGNED_IN",
        entityType: "User",
        entityId: user.id,
        ipAddress: ip,
      },
    });

    const response = NextResponse.json({
      user: {
        name: user.name,
        email: user.email,
        role: user.role,
        mustChangePassword: user.mustChangePassword,
        // Not enforced (that would lock out staff who have not enrolled); the
        // client can prompt leadership and finance accounts to turn it on.
        mfaRecommended: roleIn(user.role, MFA_EXPECTED_ROLES),
      },
    });
    const cookie = sessionCookie(token);
    response.cookies.set(cookie.name, cookie.value, cookie.options);
    return response;
  } catch (error) {
    // ── Do NOT answer 401 for an infrastructure failure ───────────────────
    // This used to be a bare `catch { 401 }`, so a database outage told every
    // user their password was wrong. That is actively harmful: staff retype
    // credentials that are correct, burn through the 3-failures-per-email
    // limiter, and lock themselves out for 15 minutes on top of the outage.
    // It also hides the real fault — the logs show a wall of "bad password"
    // while the actual problem is that Postgres is unreachable.
    //
    // A malformed body is still the caller's fault (400). Anything else is
    // ours: 503 with Retry-After, and the error is logged rather than
    // swallowed.
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Invalid email or password." }, { status: 400 });
    }

    logger.error("Login failed with an unexpected error", {
      error: error instanceof Error ? error.message : String(error),
      ipAddress: ip,
    });

    return NextResponse.json(
      { error: "Sign-in is temporarily unavailable. Please try again in a moment." },
      { status: 503, headers: { "Retry-After": "10" } },
    );
  }
}
