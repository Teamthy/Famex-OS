import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { confirmMfaEnrolment, disableMfa, startMfaEnrolment } from "@/lib/mfa";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { MFA_EXPECTED_ROLES, MFA_REQUIRED_ROLES, roleIn } from "@/lib/roles";
import { enforceRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

/**
 * Self-service MFA management (B). Any signed-in user may enrol; leadership
 * and finance roles are expected to (lib/roles.ts MFA_EXPECTED_ROLES).
 *
 *   GET                     → { enabled, enrolledAt, recoveryCodesRemaining, recommended }
 *   POST {action:"START"}  → { secret, otpauthUrl } (pending until confirmed)
 *   POST {action:"CONFIRM", code} → { recoveryCodes } (shown ONCE)
 *   POST {action:"DISABLE", code} → { enabled:false } (needs a live code)
 */
const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("START") }),
  z.object({ action: z.literal("CONFIRM"), code: z.string().trim().min(6).max(32) }),
  z.object({ action: z.literal("DISABLE"), code: z.string().trim().min(6).max(32) }),
]);

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const user = await prisma.user.findUnique({
    where: { id: session.id },
    select: { mfaEnabled: true, mfaEnrolledAt: true },
  });
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const recoveryCodesRemaining = user.mfaEnabled
    ? await prisma.mfaRecoveryCode.count({ where: { userId: session.id, usedAt: null } })
    : 0;

  return NextResponse.json({
    enabled: user.mfaEnabled,
    enrolledAt: user.mfaEnrolledAt?.toISOString() ?? null,
    recoveryCodesRemaining,
    // Leadership and finance accounts are EXPECTED to enrol but are not forced
    // to (forcing it would lock out staff who have not set it up yet). The
    // settings page shows this as a prompt.
    recommended: !user.mfaEnabled && roleIn(session.role, MFA_EXPECTED_ROLES),
  });
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const body = postSchema.parse(await request.json());
    if (body.action === "DISABLE" && roleIn(session.role, MFA_REQUIRED_ROLES)) {
      return NextResponse.json(
        { error: "MFA cannot be disabled for a Super Admin account." },
        { status: 403 },
      );
    }

    // CONFIRM and DISABLE both test a six-digit code. Without a limit a live
    // session (or a stolen one) could simply try all million. Same budget and
    // key as the sign-in second step, so the two cannot be played off each other.
    if (body.action === "CONFIRM" || body.action === "DISABLE") {
      const limit = await enforceRateLimit("login", `mfa:${session.id}`);
      if (!limit.success) {
        return NextResponse.json(
          {
            error: limit.configurationError
              ? "Two-factor settings are temporarily unavailable."
              : "Too many code attempts. Please try again later.",
          },
          {
            status: limit.configurationError ? 503 : 429,
            headers: { "Retry-After": String(limit.retryAfterSeconds) },
          },
        );
      }
    }

    if (body.action === "START") {
      const school = await prisma.school.findUnique({
        where: { id: session.schoolId },
        select: { name: true },
      });
      const result = await startMfaEnrolment({
        userId: session.id,
        issuer: school?.name ?? "Famex OS",
      });
      return NextResponse.json(result);
    }

    if (body.action === "CONFIRM") {
      const result = await confirmMfaEnrolment({ userId: session.id, code: body.code });
      return NextResponse.json({ enabled: true, recoveryCodes: result.recoveryCodes });
    }

    await disableMfa({ userId: session.id, code: body.code });
    return NextResponse.json({ enabled: false });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Enter the 6-digit code from your app." }, { status: 400 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not update two-factor settings." },
      { status: 400 },
    );
  }
}
