import { ExamAttemptStatus, ExamStatus, type Prisma } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { finalizeAttempt, requireStudentExamContext } from "@/lib/exams";
import { getStudentFeeLock } from "@/lib/fee-lock";
import {
  classifyOfflineTiming,
  classifyServerTiming,
  isAuthenticatedPacket,
  offlineSyncAllowanceMinutes,
  offlineTimingProblem,
  packetMatchesStoredSnapshot,
  packetSignatureKind,
  readOfflinePacketSnapshot,
  reconcileAnswers,
  verifyPacket,
  type PacketVerification,
} from "@/lib/offline-packet";
import { prisma } from "@/lib/prisma";
import { examMinutes } from "@/lib/exams";
import { startWindowRefusal, studentSubjectIds } from "@/lib/subjects";

export const dynamic = "force-dynamic";

/**
 * Offline replay endpoint.
 *
 * A paper was downloaded, sat with no connectivity, and is now being handed in.
 * The device supplies its answers, the times it saw, and the manifest+signature
 * it was given at download. This route's job is to take that sitting and lose
 * none of it:
 *
 *   • IDEMPOTENT — the client attempt id is derived from the exam and the moment
 *     the paper was opened, so a double-tap, a retry after a dropped connection
 *     and a replay after a force-quit all resolve to the same ExamAttempt. It is
 *     never used to create a second attempt for the same sitting.
 *
 *   • NOTHING IS DISCARDED SILENTLY — answers whose questions no longer exist are
 *     counted and recorded, not filtered away. Previously the route filtered and
 *     returned `savedAnswers: 6` for a student who had answered twelve.
 *
 *   • NOTHING IS GRADED ON THE CLIENT'S WORD — the server re-grades from the
 *     stored responses using `finalizeAttempt`, the same code that grades a live
 *     sitting. The device never had the answer key.
 *
 *   • A CHANGED PAPER IS REPORTED — if the paper was edited after download, the
 *     signature still verifies (the manifest is intact) but the fingerprint no
 *     longer matches the questions. That is recorded on the attempt and the
 *     sitting is accepted: a teacher fixing a typo overnight must not destroy a
 *     paper a child actually sat.
 *
 *   • A LATE SITTING IS KEPT — timing is compared against the paper's own
 *     duration, and a sitting past its window is recorded for review rather than
 *     silently accepted or silently binned.
 *
 *   • THE DEVICE IS NOT THE CLOCK, AND NOT THE PAPER — a sitting is marked
 *     automatically only when it presents the signed packet this server handed
 *     out for it AND reaches the server within the paper's duration (plus a
 *     sync allowance) of the moment the SERVER recorded handing it out. A
 *     device's own start and end times are evidence against it, never for it.
 *     Anything else is kept and held for a teacher.
 *
 *   • IT ONLY EVER ATTACHES TO AN OFFLINE SITTING — a live online attempt is
 *     never adopted by a replay; that was a way to hand in an online paper
 *     hours late with a start time of the student's choosing.
 */
const schema = z.object({
  clientAttemptId: z.string().min(4).max(120),
  startedAt: z.string().min(8),
  submittedAt: z.string().min(8).nullable().optional(),
  durationMinutes: z.number().int().positive().max(600),
  answers: z
    .array(
      z.object({
        questionId: z.string().min(1),
        response: z.string().max(10_000).nullable(),
      }),
    )
    .max(1000)
    .default([]),
  finalize: z.boolean().default(false),
  /**
   * Manifest + signature handed out with the paper. Still optional in the
   * schema so a client that omits them gets a specific refusal (or a held
   * sitting) rather than a generic "bad payload" — but a sitting without them
   * is never created and never marked automatically.
   */
  manifest: z
    .object({
      examId: z.string().min(1),
      packetId: z.string(),
      fingerprint: z.string(),
      questionCount: z.number().int().min(0),
      totalMarks: z.number().int().min(0),
      durationMinutes: z.number().int().positive(),
      sessionLabel: z.string().nullable(),
      termIndex: z.number().int().nullable(),
      downloadedAt: z.string(),
    })
    .nullable()
    .optional(),
  signature: z.string().nullable().optional(),
});

type AttemptMetadata = Record<string, Prisma.InputJsonValue | null>;

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const guard = await requireStudentExamContext();
  if (!guard.ok) return guard.response;
  const studentContext = guard.context;
  const { id: examId } = await context.params;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await request.json());
  } catch {
    return NextResponse.json(
      { error: "Invalid offline replay payload.", code: "BAD_PAYLOAD" },
      { status: 400 },
    );
  }

  const exam = await prisma.exam.findFirst({
    where: {
      id: examId,
      classId: studentContext.studentProfile.currentClassId,
      schoolId: studentContext.user.schoolId,
    },
    include: {
      questions: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (!exam) return NextResponse.json({ error: "Exam not found for your class." }, { status: 404 });

  // A paper whose duration no longer matches the device's is genuinely stale —
  // the sitting cannot be mapped onto this paper at all.
  if (Math.abs(body.durationMinutes - examMinutes(exam)) > 2) {
    return NextResponse.json(
      {
        error: "This paper changed since it was downloaded. Your answers were not saved.",
        code: "STALE_PACKAGE",
      },
      { status: 409 },
    );
  }

  const startedMs = new Date(body.startedAt).getTime();
  const submittedMs = body.submittedAt ? new Date(body.submittedAt).getTime() : null;
  if (!Number.isFinite(startedMs)) {
    return NextResponse.json({ error: "Invalid start time." }, { status: 400 });
  }

  // Before grading anything: could this sitting have happened? The only
  // timing evidence here is the device's own account, and without a
  // plausibility bound a device can write an attempt into a term that has
  // already been compiled and released.
  const timingProblem = offlineTimingProblem({
    startedAt: body.startedAt,
    submittedAt: body.submittedAt ?? null,
    downloadedAt: body.manifest?.downloadedAt ?? null,
    availableUntil: exam.availableUntil ? exam.availableUntil.toISOString() : null,
    scheduledFor: exam.scheduledFor ? exam.scheduledFor.toISOString() : null,
  });
  if (timingProblem) {
    return NextResponse.json(
      { error: timingProblem.message, code: timingProblem.code },
      { status: 409 },
    );
  }

  const timing = classifyOfflineTiming({
    startedAt: body.startedAt,
    submittedAt: body.submittedAt ?? null,
    durationMinutes: examMinutes(exam),
  });

  // Verify the packet the device sat, against the paper as it stands now. No
  // packet at all is a failed verification, not a skipped one.
  const verification: PacketVerification = body.manifest
    ? verifyPacket({
        manifest: body.manifest,
        signature: body.signature,
        currentQuestions: exam.questions.map((question) => ({
          id: question.id,
          type: question.type,
          marks: question.marks,
          sortOrder: question.sortOrder,
          questionText: question.questionText,
          options: question.options,
          correctKey: question.correctKey,
          correctText: question.correctText,
        })),
      })
    : {
        ok: false,
        reason: "NO_SIGNATURE",
        detail: "The device did not present the signed packet it was given with this paper.",
      };
  // ── Idempotency ────────────────────────────────────────────────────────────
  // The indexed clientAttemptId is the fast path. The metadata scan remains for
  // attempts created before that column existed, and self-heals them.
  let serverAttempt = await prisma.examAttempt.findFirst({
    where: {
      examId,
      studentProfileId: studentContext.studentProfile.id,
      clientAttemptId: body.clientAttemptId,
    },
    orderBy: { createdAt: "desc" },
  });

  if (!serverAttempt) {
    const prior = await prisma.examAttempt.findMany({
      where: { examId, studentProfileId: studentContext.studentProfile.id },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    const legacy = prior.find(
      (attempt) =>
        ((attempt.metadata as AttemptMetadata | null)?.clientAttemptId ?? null) ===
        body.clientAttemptId,
    );
    if (legacy) {
      if (!legacy.clientAttemptId) {
        await prisma.examAttempt.update({
          where: { id: legacy.id },
          data: { clientAttemptId: body.clientAttemptId },
        });
      }
      serverAttempt = legacy;
    }
  }

  // ── Which server attempt is this sitting? ──────────────────────────────────
  // Not known by its client id: either the row the offline-package endpoint
  // created when it handed the paper out (claimed below), or nothing yet.
  const latest = serverAttempt
    ? null
    : await prisma.examAttempt.findFirst({
        where: { examId, studentProfileId: studentContext.studentProfile.id },
        orderBy: { attemptNumber: "desc" },
      });
  const claimable = latest?.status === ExamAttemptStatus.IN_PROGRESS ? latest : null;

  if (claimable) {
    if (claimable.clientAttemptId && claimable.clientAttemptId !== body.clientAttemptId) {
      return NextResponse.json(
        {
          error: "Another sitting is already in progress for this paper.",
          code: "ATTEMPT_IN_PROGRESS",
        },
        { status: 409 },
      );
    }
    // Only a sitting the server itself opened as OFFLINE may be adopted. An
    // ONLINE attempt is being sat live against the server's own deadline; a
    // replay claiming it could hand that paper in at any later time with
    // whatever "started at" the device chose to report.
    if (claimable.deliveryMode !== "OFFLINE") {
      return NextResponse.json(
        {
          error:
            "This paper is being sat online. Finish it online; an offline copy cannot replace it.",
          code: "ATTEMPT_IN_PROGRESS",
        },
        { status: 409 },
      );
    }
  }

  // The attempt this packet has to belong to — known, or about to be claimed.
  // (The claim used to happen AFTER this check, against no attempt at all, so
  // a claimed sitting was never compared with the paper it was issued.)
  const anchorAttempt = serverAttempt ?? claimable;
  const storedPacketSnapshot = readOfflinePacketSnapshot(anchorAttempt?.metadata);
  const packetBelongsToAttempt =
    !storedPacketSnapshot ||
    packetMatchesStoredSnapshot(body.manifest, body.signature, storedPacketSnapshot);
  const packetMismatch = !packetBelongsToAttempt
    ? "BAD_SIGNATURE"
    : !verification.ok
      ? verification.reason
      : null;
  const packetMismatchDetail = !packetBelongsToAttempt
    ? "The packet does not match the version assigned to this attempt."
    : !verification.ok
      ? verification.detail
      : null;
  const authenticatedPacket =
    packetBelongsToAttempt &&
    isAuthenticatedPacket(verification) &&
    body.manifest?.examId === exam.id &&
    body.manifest.durationMinutes === examMinutes(exam) &&
    body.manifest.durationMinutes === body.durationMinutes;

  // ── The server's own clocks ────────────────────────────────────────────────
  // When did THIS SERVER hand the paper out? Two sources a device cannot edit:
  // the attempt row it created at download, and the `downloadedAt` inside a
  // signature that covers it. Either may be missing; the earlier one wins.
  const receivedMs = Date.now();
  const trustedStarts: number[] = [];
  if (anchorAttempt) trustedStarts.push(anchorAttempt.startedAt.getTime());
  if (authenticatedPacket && body.manifest && body.signature) {
    let bound = false;
    try {
      bound = packetSignatureKind(body.manifest, body.signature) === "BOUND";
    } catch {
      bound = false;
    }
    const downloadedMs = new Date(body.manifest.downloadedAt).getTime();
    if (bound && Number.isFinite(downloadedMs)) trustedStarts.push(downloadedMs);
  }
  const serverTiming = classifyServerTiming({
    trustedStartMs: trustedStarts.length ? Math.min(...trustedStarts) : null,
    deadlineMs: anchorAttempt ? anchorAttempt.deadlineAt.getTime() : null,
    receivedMs,
    durationMinutes: examMinutes(exam),
    allowanceMinutes: offlineSyncAllowanceMinutes(),
  });
  const late = timing.late || serverTiming.late;

  // Replays for a server-known sitting remain valid if enrolment changed after
  // the paper was downloaded. A first-time replay cannot create an attempt for
  // a subject this student is not enrolled in.
  if (
    !anchorAttempt &&
    exam.subjectId &&
    !(await studentSubjectIds(studentContext.studentProfile.id)).includes(exam.subjectId)
  ) {
    return NextResponse.json(
      { error: "You are not enrolled in this subject.", code: "NOT_ENROLLED" },
      { status: 403 },
    );
  }

  const metadata = {
    ...((anchorAttempt?.metadata as AttemptMetadata | null) ?? {}),
    clientAttemptId: body.clientAttemptId,
    offlineReplay: true,
    offlineStartedAt: body.startedAt,
    offlineSubmittedAt: body.submittedAt ?? null,
    lateOffline: late,
    offlineOverrunMinutes: timing.overrunMinutes,
    serverLateReason: serverTiming.reason,
    serverElapsedMinutes: serverTiming.elapsedMinutes,
    packetMismatch,
    packetMismatchDetail,
    packetFingerprint: body.manifest?.fingerprint ?? null,
    ...(packetMismatch || late ? { offlineReplayAnswers: body.answers } : {}),
    // A sitting this replay is about to create has no server copy of its
    // paper. Keep the paper as the device received it, when it is still the
    // paper we hold, so a held sitting can be reviewed against it.
    ...(!anchorAttempt && verification.ok && body.manifest && body.signature
      ? {
          offlineQuestionSnapshot: {
            manifest: body.manifest,
            signature: body.signature,
            questions: exam.questions.map((question) => ({
              id: question.id,
              type: question.type,
              marks: question.marks,
              sortOrder: question.sortOrder,
              questionText: question.questionText,
              options: question.options,
              correctKey: question.correctKey,
              correctText: question.correctText,
            })),
          } as unknown as Prisma.InputJsonValue,
        }
      : {}),
  };

  if (!serverAttempt) {
    // First contact for this sitting.
    //
    // A replayed paper is accepted even if the exam has since closed — it was
    // sat while open, and refusing it would destroy work. A NEW paper (not
    // published, no window) is still refused unless the student is finalising
    // something they legitimately started.
    const feeLock = await getStudentFeeLock(
      studentContext.user.schoolId,
      studentContext.studentProfile.id,
    );
    const signedOfflineFinalization = body.finalize && authenticatedPacket;
    if (feeLock && !signedOfflineFinalization) {
      return NextResponse.json({ error: feeLock.message, code: "FEE_LOCK" }, { status: 402 });
    }

    if (exam.status !== ExamStatus.PUBLISHED && !signedOfflineFinalization) {
      return NextResponse.json(
        { error: "This exam is not open for new attempts.", code: "NOT_OPEN" },
        { status: 409 },
      );
    }

    if (claimable) {
      // The offline-package endpoint already creates and snapshots the server
      // attempt before handing the paper to the device. Reuse that active row
      // on replay rather than creating a second sitting; claim its idempotency
      // key so subsequent sync retries find it directly.
      if (claimable.clientAttemptId === body.clientAttemptId) {
        serverAttempt = claimable;
      } else {
        const claimed = await prisma.examAttempt.updateMany({
          where: {
            id: claimable.id,
            status: ExamAttemptStatus.IN_PROGRESS,
            clientAttemptId: null,
            // Re-checked in the write: a sitting that went online between the
            // read above and this claim is not adopted.
            deliveryMode: "OFFLINE",
          },
          data: { clientAttemptId: body.clientAttemptId },
        });
        if (claimed.count === 1) {
          serverAttempt = { ...claimable, clientAttemptId: body.clientAttemptId };
        } else {
          const raced = await prisma.examAttempt.findUnique({ where: { id: claimable.id } });
          if (!raced || raced.clientAttemptId !== body.clientAttemptId) {
            return NextResponse.json(
              {
                error: "Another sitting is already in progress for this paper.",
                code: "ATTEMPT_IN_PROGRESS",
              },
              { status: 409 },
            );
          }
          serverAttempt = raced;
        }
      }
    }

    // ── No server attempt at all: this replay would CREATE the sitting ──────
    // The offline-package endpoint opens an attempt whenever it releases a
    // paper, so this path is only reached by a paper that was handed out
    // before that was true. It is the one place a device's word could become
    // a sitting, so it is held to the paper's own rules.
    let hasRetakeGrant = false;
    if (!serverAttempt) {
      // 1. It must be OUR paper: a signature this server issued for this exam.
      if (!authenticatedPacket) {
        return NextResponse.json(
          {
            error:
              "This sitting did not come with the signed paper it was downloaded with, so it cannot be recorded. Your answers are still on the device — ask your teacher.",
            code: "PACKET_REQUIRED",
          },
          { status: 409 },
        );
      }
      // 2. A paper that was never published was never handed out to sit.
      if (exam.status === ExamStatus.DRAFT) {
        return NextResponse.json(
          { error: "This exam is not open for new attempts.", code: "NOT_OPEN" },
          { status: 409 },
        );
      }

      if (latest) {
        // A finished attempt exists and this is a DIFFERENT sitting. It is only
        // allowed if the teacher granted a retake — otherwise a device replaying
        // twice would create a free second sitting.
        const grant = await prisma.examRetake.findUnique({
          where: {
            examId_studentProfileId: {
              examId,
              studentProfileId: studentContext.studentProfile.id,
            },
          },
        });
        if (!grant || grant.used) {
          return NextResponse.json(
            {
              error: "You have already taken this exam. Ask your teacher to enable a retake.",
              code: "RETAKE_REQUIRED",
            },
            { status: 409 },
          );
        }
        hasRetakeGrant = true;
      }

      // 3. It must have been sat inside the paper's window:
      //    scheduledFor <= startedAt <= availableUntil — the same rule, from
      //    the same function, as starting online. (A granted retake may start
      //    after the close, exactly as it may online; never before the open.)
      const windowRefusal = startWindowRefusal({
        scheduledFor: exam.scheduledFor,
        availableUntil: exam.availableUntil,
        hasRetake: hasRetakeGrant,
        now: new Date(startedMs),
      });
      if (windowRefusal) {
        return NextResponse.json(
          {
            error:
              windowRefusal.code === "NOT_OPEN_YET"
                ? "This sitting claims to have started before the paper opened and cannot be accepted."
                : "This sitting claims to have started after the paper closed and cannot be accepted.",
            code: windowRefusal.code,
          },
          { status: 409 },
        );
      }
    }

    if (!serverAttempt) {
      const deadlineAt = new Date(startedMs + examMinutes(exam) * 60_000);
      try {
        serverAttempt = await prisma.$transaction(async (tx) => {
          if (latest && latest.status !== ExamAttemptStatus.IN_PROGRESS) {
            const grant = await tx.examRetake.findUnique({
              where: {
                examId_studentProfileId: {
                  examId,
                  studentProfileId: studentContext.studentProfile.id,
                },
              },
            });
            if (!grant || grant.used) throw new Error("RETAKE_REQUIRED");
            await tx.examRetake.update({ where: { id: grant.id }, data: { used: true } });
          }
          return tx.examAttempt.create({
            data: {
              examId,
              studentProfileId: studentContext.studentProfile.id,
              attemptNumber: (latest?.attemptNumber || 0) + 1,
              // Never earlier than the moment the student handed in: clock skew
              // on a device must not produce a deadline in the past for a sitting
              // that has already been completed.
              deadlineAt: submittedMs
                ? new Date(Math.max(deadlineAt.getTime(), submittedMs))
                : deadlineAt,
              status: ExamAttemptStatus.IN_PROGRESS,
              clientAttemptId: body.clientAttemptId,
              deliveryMode: "SYNCED",
              offlineStartedAt: new Date(startedMs),
              offlineEndedAt: submittedMs ? new Date(submittedMs) : null,
              metadata,
            },
          });
        });
      } catch (error) {
        if (error instanceof Error && error.message === "RETAKE_REQUIRED") {
          return NextResponse.json(
            {
              error: "You have already taken this exam. Ask your teacher to enable a retake.",
              code: "RETAKE_REQUIRED",
            },
            { status: 409 },
          );
        }
        if (
          typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "P2002"
        ) {
          // A concurrent retry won; serve its attempt.
          const raced = await prisma.examAttempt.findFirst({
            where: {
              examId,
              studentProfileId: studentContext.studentProfile.id,
              clientAttemptId: body.clientAttemptId,
            },
          });
          if (raced) serverAttempt = raced;
          else throw error;
        } else {
          throw error;
        }
      }
    }
  }

  if (!serverAttempt) {
    return NextResponse.json(
      { error: "Could not record this sitting. Your answers are still on the device." },
      { status: 500 },
    );
  }

  const serverId = serverAttempt.id;
  const alreadyFinalized = serverAttempt.status !== ExamAttemptStatus.IN_PROGRESS;

  // ── Answers ────────────────────────────────────────────────────────────────
  // The reconciliation is computed over EVERY answer the device sent, so the
  // orphaned count is the student's whole paper, not a filtered subset.
  const reconciliation = reconcileAnswers({
    answers: body.answers,
    currentQuestions: exam.questions.map((question) => ({
      id: question.id,
      marks: question.marks,
    })),
  });

  if (!alreadyFinalized) {
    const existing = await prisma.examAnswer.findMany({
      where: { attemptId: serverId },
      select: { questionId: true, response: true },
    });
    const stored = new Map(existing.map((answer) => [answer.questionId, answer.response]));
    const changed = reconciliation.accepted.filter(
      (answer) =>
        !stored.has(answer.questionId) || stored.get(answer.questionId) !== answer.response,
    );

    // Merge, never replace: an answer the device no longer sends (because it
    // was cleared by a crash, or the student reopened a fresh copy) must not
    // erase a response the server already holds. Losing a saved answer is the
    // one failure this pipeline exists to prevent.
    if (changed.length) {
      await prisma.$transaction(
        changed.map((answer) =>
          prisma.examAnswer.upsert({
            where: { attemptId_questionId: { attemptId: serverId, questionId: answer.questionId } },
            update: { response: answer.response },
            create: {
              attemptId: serverId,
              questionId: answer.questionId,
              response: answer.response,
            },
          }),
        ),
      );
    }

    await prisma.examAttempt.update({
      where: { id: serverId },
      data: {
        deliveryMode: "SYNCED",
        offlineStartedAt: serverAttempt.offlineStartedAt ?? new Date(startedMs),
        offlineEndedAt: submittedMs ? new Date(submittedMs) : serverAttempt.offlineEndedAt,
        metadata,
      },
    });
  }

  // Questions that vanished between download and sync are recorded next to the
  // answers that referred to them, so a teacher sees what was asked and could
  // not be marked.
  const orphanCount = reconciliation.orphaned.length;
  const missingCount = reconciliation.missing.length;

  if (body.finalize && !alreadyFinalized) {
    if (packetMismatch) {
      // Preserve the sitting and all accepted answers, but never compute a
      // score against a question set different from the signed packet. A
      // teacher must review the changed-paper attempt before any result can be
      // treated as authoritative.
      await prisma.examAttempt.update({
        where: { id: serverId },
        data: {
          status: ExamAttemptStatus.SUBMITTED,
          submittedAt: new Date(),
          metadata: {
            ...metadata,
            requiresManualReview: true,
            orphanedAnswers: orphanCount,
            missingAnswers: missingCount,
          },
        },
      });
      return NextResponse.json({
        ok: true,
        submitted: true,
        reviewRequired: true,
        attemptId: serverId,
        acceptedAnswers: reconciliation.accepted.length,
        orphanedAnswers: orphanCount,
        missingAnswers: missingCount,
        packetMismatch,
        message:
          "Your answers are saved, but the paper changed after download. Your teacher must review this sitting before it can be scored.",
      });
    }

    if (late) {
      // Late sittings are held for a human. Marking them would put a score in a
      // permanent result that may have been earned with the paper open overnight.
      // "Late" is the device's own account running over the paper's time, OR
      // the hand-in reaching the server too long after the server handed the
      // paper out — whichever the evidence shows. The device cannot talk its
      // way out of the second.
      await prisma.examAttempt.update({
        where: { id: serverId },
        data: {
          status: ExamAttemptStatus.SUBMITTED,
          submittedAt: new Date(),
          metadata: {
            ...metadata,
            lateOffline: true,
            requiresManualReview: true,
            orphanedAnswers: orphanCount,
            missingAnswers: missingCount,
          },
        },
      });
      return NextResponse.json({
        ok: true,
        submitted: true,
        lateForReview: true,
        attemptId: serverId,
        acceptedAnswers: reconciliation.accepted.length,
        orphanedAnswers: orphanCount,
        missingAnswers: missingCount,
        packetMismatch,
        message:
          "Your answers are saved. This sitting ran past the paper's time, so your teacher will review it before it is scored.",
      });
    }

    const finalized = await finalizeAttempt(serverId);
    if (finalized) {
      await prisma.examAttempt.update({
        where: { id: serverId },
        data: {
          metadata: { ...metadata, orphanedAnswers: orphanCount, missingAnswers: missingCount },
        },
      });
    }
    return NextResponse.json({
      ok: true,
      submitted: true,
      attemptId: serverId,
      status: finalized?.status ?? null,
      acceptedAnswers: reconciliation.accepted.length,
      orphanedAnswers: orphanCount,
      missingAnswers: missingCount,
      packetMismatch,
      message: packetMismatch
        ? "Submitted. Your paper changed after you downloaded it, so your teacher may review this sitting."
        : "Offline exam submitted successfully.",
    });
  }

  return NextResponse.json({
    ok: true,
    synced: true,
    submitted: alreadyFinalized,
    attemptId: serverId,
    acceptedAnswers: reconciliation.accepted.length,
    orphanedAnswers: orphanCount,
    missingAnswers: missingCount,
    packetMismatch,
    message: packetMismatch ? "Answers saved. Your teacher may need to review this sitting." : null,
  });
}
