import { UserRole } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireModule } from "@/lib/module-guard";
import { ROLE_GRANT_REFUSED, STAFF_ROLES } from "@/lib/people";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/requests";
import { canGrantRole, outranks } from "@/lib/roles";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Account access control for a member of staff or a parent — offboarding.
 *
 * Until this existed there was no way to take access away from someone who
 * had left: no suspend, no role change, no forced sign-out, no way to clear a
 * lost authenticator. `isSuspended` and `tokenVersion` were read on every
 * request (lib/session.ts) and written by nothing an administrator could
 * reach.
 *
 *   POST { userId, action, reason, role? }
 *     SUSPEND       — block sign-in and end every session
 *     REACTIVATE    — lift a suspension
 *     CHANGE_ROLE   — staff only; `role` is the new role
 *     FORCE_LOGOUT  — end every session, account otherwise untouched
 *     RESET_MFA     — remove the second factor so it can be enrolled again
 *
 * ── Who may do what to whom
 *
 *   • ADMIN only (DIRECTOR and SUPER_ADMIN inherit). Not the wider
 *     people-admin group: a coordinator can add teachers, not remove an
 *     administrator's access.
 *   • Never yourself — nobody locks themselves out, or quietly promotes
 *     themselves, through this route.
 *   • Never someone who outranks you (lib/roles.ts ROLE_RANK).
 *   • A new role obeys the same rule as creating an account with it
 *     (canGrantRole): you must strictly outrank it.
 *   • Students are out of scope — their accounts follow enrolment
 *     (/api/admin/students/[id]/login). Super Admin accounts are managed by
 *     the deployment operator, not from inside a school.
 *
 * Every action bumps `tokenVersion` (ending the target's sessions) and writes
 * an audit row in the SAME transaction as the change.
 */
const ACCOUNT_ADMIN_ROLES = [UserRole.ADMIN];

const schema = z
  .object({
    userId: z.string().trim().min(1),
    action: z.enum(["SUSPEND", "REACTIVATE", "CHANGE_ROLE", "FORCE_LOGOUT", "RESET_MFA"]),
    /** A silent suspension or demotion is not auditable. */
    reason: z.string().trim().min(4).max(300),
    role: z.enum(STAFF_ROLES).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.action === "CHANGE_ROLE" && !input.role) {
      ctx.addIssue({ code: "custom", path: ["role"], message: "Choose the new role." });
    }
  });

const AUDIT_ACTION = {
  SUSPEND: "USER_SUSPENDED",
  REACTIVATE: "USER_REACTIVATED",
  CHANGE_ROLE: "USER_ROLE_CHANGED",
  FORCE_LOGOUT: "USER_SESSIONS_REVOKED",
  RESET_MFA: "USER_MFA_RESET",
} as const;

export async function POST(request: NextRequest) {
  const guard = await requireModule("users", ACCOUNT_ADMIN_ROLES);
  if (!guard.ok) return guard.response;
  const actor = guard.user;

  let input: z.infer<typeof schema>;
  try {
    input = schema.parse(await request.json());
  } catch {
    return NextResponse.json(
      { error: "Choose an action and give a reason (at least 4 characters)." },
      { status: 400 },
    );
  }

  if (input.userId === actor.id) {
    return NextResponse.json(
      {
        error: "You cannot change your own account access. Ask another administrator.",
        code: "SELF_ACTION",
      },
      { status: 403 },
    );
  }

  const target = await prisma.user.findFirst({
    where: { id: input.userId, schoolId: actor.schoolId },
    select: { id: true, email: true, role: true, isSuspended: true, mfaEnabled: true },
  });
  if (!target) return NextResponse.json({ error: "Account not found." }, { status: 404 });

  if (target.role === UserRole.STUDENT) {
    return NextResponse.json(
      { error: "Student accounts are managed from the student's own record." },
      { status: 400 },
    );
  }
  if (target.role === UserRole.SUPER_ADMIN) {
    return NextResponse.json(
      { error: "Super Admin accounts are managed by the deployment operator." },
      { status: 403 },
    );
  }
  if (outranks(target.role, actor.role)) {
    return NextResponse.json(
      {
        error: "This account is senior to yours. Ask a more senior administrator.",
        code: "TARGET_OUTRANKS_ACTOR",
      },
      { status: 403 },
    );
  }

  if (input.action === "CHANGE_ROLE") {
    const newRole = input.role as (typeof STAFF_ROLES)[number];
    if (target.role === UserRole.PARENT) {
      return NextResponse.json(
        { error: "A parent account cannot be turned into a staff account. Invite them as staff." },
        { status: 400 },
      );
    }
    if (!canGrantRole(actor.role, newRole)) {
      return NextResponse.json(ROLE_GRANT_REFUSED, { status: 403 });
    }
    if (newRole === target.role) {
      return NextResponse.json({ error: "The account already has that role." }, { status: 409 });
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const changed = await tx.user.update({
      where: { id: target.id },
      data: {
        // Every action ends the target's existing sessions. For REACTIVATE
        // that is a no-op in practice (a suspended account has none that
        // work) and keeps "this route always revokes" true without a branch.
        tokenVersion: { increment: 1 },
        ...(input.action === "SUSPEND" ? { isSuspended: true } : {}),
        ...(input.action === "REACTIVATE" ? { isSuspended: false } : {}),
        ...(input.action === "CHANGE_ROLE" ? { role: input.role } : {}),
        ...(input.action === "RESET_MFA"
          ? { mfaEnabled: false, mfaSecretEncrypted: null, mfaEnrolledAt: null }
          : {}),
      },
      select: { id: true, email: true, role: true, isSuspended: true, mfaEnabled: true },
    });
    if (input.action === "RESET_MFA") {
      await tx.mfaRecoveryCode.deleteMany({ where: { userId: target.id } });
    }
    await tx.refreshToken.updateMany({
      where: { userId: target.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        schoolId: actor.schoolId,
        actorUserId: actor.id,
        action: AUDIT_ACTION[input.action],
        entityType: "User",
        entityId: target.id,
        ipAddress: getClientIp(request),
        metadata: {
          email: target.email,
          reason: input.reason,
          actorRole: actor.role,
          previousRole: target.role,
          newRole: changed.role,
          wasSuspended: target.isSuspended,
          hadMfa: target.mfaEnabled,
        },
      },
    });
    return changed;
  });

  return NextResponse.json({
    ok: true,
    action: input.action,
    user: updated,
    sessionsRevoked: true,
  });
}
