import { UserRole } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { sweepExpiredExamAttempts } from "@/lib/exam-sweep";
import { hasJobsSecret } from "@/lib/jobs-auth";
import { logger } from "@/lib/logger";
import { bridgeAttendanceAlerts, dispatchDueNotifications } from "@/lib/notifications";
import { requireRole } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The scheduler tick.
 *
 * Authorisation is `Authorization: Bearer ${JOBS_SECRET|CRON_SECRET}` — the
 * one form every scheduler in this repo sends (Vercel Cron, both compose
 * sidecars, the OCI systemd unit). There is no other header: a sidecar that
 * invents its own (`x-jobs-secret`) gets a 401 on every tick.
 *
 * An ADMIN/DIRECTOR session may also trigger a run by hand — POST only.
 */
async function runTick() {
  const bridge = await bridgeAttendanceAlerts();
  const result = await dispatchDueNotifications();

  // Expired exam sittings ride on the same tick so every existing scheduler
  // picks the sweep up with no new wiring. It must never cost a notification
  // run: a failure here is logged and reported, not thrown.
  let examSweep: Awaited<ReturnType<typeof sweepExpiredExamAttempts>> | { error: string };
  try {
    examSweep = await sweepExpiredExamAttempts();
  } catch (error) {
    logger.error("Exam attempt sweep failed", { error: String(error) });
    examSweep = { error: "sweep failed" };
  }

  return NextResponse.json({
    ok: true,
    bridgedAttendanceAlerts: bridge.bridged,
    ...result,
    examSweep,
  });
}

export async function POST(request: NextRequest) {
  if (!hasJobsSecret(request.headers.get("authorization"))) {
    const user = await requireRole([UserRole.ADMIN, UserRole.DIRECTOR]);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return runTick();
}

/**
 * GET exists for one caller: Vercel Cron, which can only issue GET and
 * authenticates with the Bearer secret. A session cookie is deliberately NOT
 * accepted here — a GET that does work for a signed-in admin is something any
 * page can trigger with an <img> tag.
 */
export async function GET(request: NextRequest) {
  if (!hasJobsSecret(request.headers.get("authorization"))) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { Allow: "POST" } },
    );
  }
  return runTick();
}
