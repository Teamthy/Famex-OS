import bcrypt from "bcryptjs";
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { enforceRateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/requests";

/**
 * Same policy as POST /api/auth/change-password. A reset is a password change;
 * a weaker rule here made "forgot password" the way to set a weaker password.
 */
const schema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(12).max(128).regex(/[A-Z]/).regex(/[a-z]/).regex(/[0-9]/),
});

const INVALID_LINK = { error: "This reset link is invalid or has expired." } as const;

class ResetTokenSpentError extends Error {}

export async function POST(request: NextRequest) {
  const limit = await enforceRateLimit("passwordResetConfirm", getClientIp(request));
  if (!limit.success) {
    return NextResponse.json(
      {
        error: limit.configurationError
          ? "Password reset is temporarily unavailable."
          : "Too many attempts. Please try again later.",
      },
      {
        status: limit.configurationError ? 503 : 429,
        headers: { "Retry-After": String(limit.retryAfterSeconds) },
      },
    );
  }

  let input: z.infer<typeof schema>;
  try {
    input = schema.parse(await request.json());
  } catch {
    return NextResponse.json(
      { error: "Use 12+ characters with uppercase, lowercase and a number." },
      { status: 400 },
    );
  }

  try {
    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: createHash("sha256").update(input.token).digest("hex") },
    });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return NextResponse.json(INVALID_LINK, { status: 400 });
    }

    const passwordHash = await bcrypt.hash(input.password, 12);
    await prisma.$transaction(async (tx) => {
      // Spend the token FIRST, conditionally. The read above is only a fast
      // refusal: two requests carrying the same link both pass it, and both
      // used to set a password. Here exactly one of them updates a row; the
      // other sees count 0 and the whole transaction rolls back.
      const spent = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (spent.count !== 1) throw new ResetTokenSpentError();

      await tx.user.update({
        where: { id: record.userId },
        // Revoke every existing JWT session in the same transaction as the
        // password change, so there is no window in which the old password is
        // gone but the old sessions still work.
        data: { passwordHash, tokenVersion: { increment: 1 } },
      });
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof ResetTokenSpentError) {
      return NextResponse.json(INVALID_LINK, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to reset password." }, { status: 400 });
  }
}
