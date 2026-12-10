import { ExamAttemptStatus, ExamDeliveryMode } from "@prisma/client";
import { finalizeAttempt } from "@/lib/exams";
import { logger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/**
 * Sweep for sittings that ran out of time and were never handed in.
 *
 * The deadline was only ever enforced when the student's own device called
 * back (a save, a submit, a resume). Close the tab at minute five and the
 * attempt stayed IN_PROGRESS for good: never graded, never in the teacher's
 * marking list, and still "open" if the student came back to it.
 *
 * ── Two different clocks
 *
 * ONLINE sittings stream their answers to the server as they go, so once the
 * deadline (plus a short grace for a submit already in flight) has passed, the
 * server holds everything there is and can grade it.
 *
 * OFFLINE / SYNCED sittings are different: the device may hold answers the
 * server has not seen. Finalising one of those at the deadline would grade an
 * empty paper and then refuse the real one when it arrives. Those are left for
 * the replay route — which holds a late hand-in for teacher review — and are
 * only closed here once they are older than the replay route will accept at
 * all (OFFLINE_ABANDON_DAYS), so an abandoned download does not stay open
 * for ever.
 */
export const ONLINE_SWEEP_GRACE_MS = 2 * 60_000;
export const OFFLINE_ABANDON_DAYS = 30;

export async function sweepExpiredExamAttempts(
  options: { now?: Date; limit?: number } = {},
): Promise<{ examined: number; finalized: number; failed: number }> {
  const now = options.now ?? new Date();
  const onlineCutoff = new Date(now.getTime() - ONLINE_SWEEP_GRACE_MS);
  const offlineCutoff = new Date(now.getTime() - OFFLINE_ABANDON_DAYS * 24 * 60 * 60_000);

  const expired = await prisma.examAttempt.findMany({
    where: {
      status: ExamAttemptStatus.IN_PROGRESS,
      OR: [
        { deliveryMode: ExamDeliveryMode.ONLINE, deadlineAt: { lt: onlineCutoff } },
        {
          deliveryMode: { in: [ExamDeliveryMode.OFFLINE, ExamDeliveryMode.SYNCED] },
          deadlineAt: { lt: offlineCutoff },
        },
      ],
    },
    orderBy: { deadlineAt: "asc" },
    // Bounded per tick: the job runs every minute, and a backlog should drain
    // over a few ticks rather than hold one request open.
    take: options.limit ?? 200,
    select: { id: true },
  });

  let finalized = 0;
  let failed = 0;
  for (const attempt of expired) {
    try {
      // finalizeAttempt claims the IN_PROGRESS → SUBMITTED/GRADED transition
      // conditionally, so racing a student's own late submit is safe: exactly
      // one of them grades the paper.
      const result = await finalizeAttempt(attempt.id);
      if (result) finalized += 1;
    } catch (error) {
      failed += 1;
      logger.error("Exam sweep could not finalize an expired attempt", {
        attemptId: attempt.id,
        error: String(error),
      });
    }
  }

  return { examined: expired.length, finalized, failed };
}
