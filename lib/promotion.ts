import {
  Prisma,
  ClassResultStatus,
  EnrolmentOutcome,
  PromotionStatus,
  ResultLineStatus,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { promotionVerdict } from "@/lib/results-engine";
import { stageForLevel } from "@/lib/stages";
import { isTerminalLevel, nextLevelFor } from "@/lib/academic-session";
import { rolloverSubjectsForClassChanges } from "@/lib/enrolment";

/**
 * End-of-session promotion.
 *
 * This is the single most destructive operation in the product: it moves every
 * student at once, and before StudentEnrolment existed it would have silently
 * overwritten the record of where they had been.
 *
 * Two deliberate safeguards:
 *
 *  1. It is a PROPOSAL then a COMMIT, not one button. buildPlan() returns what
 *     would happen so an admin can review and override individuals; commit()
 *     only acts on the decisions handed back to it.
 *  2. commit() runs in a single transaction. A failure halfway through would
 *     otherwise leave half a school promoted and half not, with no way to tell
 *     which without reading every record.
 */

export type PromotionDecision = {
  studentProfileId: string;
  outcome: EnrolmentOutcome;
  /** Required for PROMOTED and REPEATED; ignored otherwise. */
  targetClassId?: string | null;
};

export type PlanRow = {
  studentProfileId: string;
  displayName: string;
  studentId: string;
  currentClassId: string;
  currentClassName: string;
  currentLevel: string;
  arm: string;
  /** What we propose. The admin may change this. */
  proposedOutcome: EnrolmentOutcome;
  targetClassId: string | null;
  targetClassName: string | null;
  /** Set when we could not resolve a destination — needs a human. */
  blocker: string | null;
  /** Third Term cumulative average for the session, when results are compiled. */
  yearAverage: number | null;
  yearGrade: string | null;
  /** How many terms contributed to it. Fewer than three is flagged. */
  termsCounted: number;
  /** What the result evidence alone proposes, before the class ladder is applied. */
  academicProposal: "PROMOTE" | "REPEAT" | "GRADUATE" | "UNKNOWN";
  /** Why a student's evidence does not support a clean decision. */
  academicNote: string | null;
};

/**
 * Work out what promotion WOULD do, without writing anything.
 *
 * Students in a terminal level graduate. Everyone else moves to the same arm of
 * the next level. Where that class does not exist, the row is flagged rather
 * than guessed at — putting a JSS1B student into JSS2A because JSS2B is missing
 * would be a silent, hard-to-spot error.
 */
export async function buildPlan(schoolId: string, fromSessionId: string): Promise<PlanRow[]> {
  const [enrolments, classes, session, activeProfiles] = await Promise.all([
    prisma.studentEnrolment.findMany({
      where: { schoolId, sessionId: fromSessionId, outcome: EnrolmentOutcome.IN_PROGRESS },
      include: {
        studentProfile: {
          select: { id: true, displayName: true, studentId: true, isActive: true },
        },
        classroom: {
          select: { id: true, displayName: true, level: true, arm: true, stage: true },
        },
      },
    }),
    prisma.schoolClass.findMany({
      where: { schoolId, isActive: true },
      select: { id: true, displayName: true, level: true, arm: true, capacity: true },
    }),
    prisma.academicSession.findFirst({
      where: { id: fromSessionId, schoolId },
      select: { label: true },
    }),
    prisma.studentProfile.findMany({
      where: { schoolId, isActive: true },
      select: { id: true, currentClassId: true },
    }),
  ]);

  const byLevelArm = new Map(classes.map((c) => [`${c.level}::${c.arm}`, c]));

  // ── Academic evidence ────────────────────────────────────────────────────────
  //
  // Promotion is a decision about a year's work, so it reads the year's results
  // — the same compiled rows the report card and the parent portal read. Doing
  // this per student would be one query each; it is two for the session.
  const studentIds = enrolments
    .filter((e) => e.studentProfile.isActive)
    .map((e) => e.studentProfileId);
  const results = studentIds.length
    ? await prisma.termResult.findMany({
        where: {
          schoolId,
          studentProfileId: { in: studentIds },
          sessionLabel: session?.label ?? "",
          status: ResultLineStatus.INCLUDED,
        },
        orderBy: { termIndex: "desc" },
        select: {
          studentProfileId: true,
          termIndex: true,
          cumulativeAverage: true,
          cumulativeGrade: true,
          termsCounted: true,
        },
      })
    : [];

  // The latest term per student carries that student's running year average.
  const latestResult = new Map<string, (typeof results)[number]>();
  for (const row of results) {
    const current = latestResult.get(row.studentProfileId);
    if (!current || row.termIndex > current.termIndex) {
      latestResult.set(row.studentProfileId, row);
    }
  }

  const passMarks = await resolvePassMarks(schoolId);

  // Which classes have actually been released? A year average from an unreleased
  // term is a draft number; promoting a whole class on it and then releasing
  // corrections is how a "promoted" student ends up below the pass mark.
  const released = await prisma.classTermResult.findMany({
    where: { schoolId, sessionLabel: session?.label ?? "", status: ClassResultStatus.RELEASED },
    select: { classId: true, termIndex: true },
  });
  const releasedTermsByClass = new Map<string, Set<number>>();
  for (const row of released) {
    const set = releasedTermsByClass.get(row.classId) ?? new Set<number>();
    set.add(row.termIndex);
    releasedTermsByClass.set(row.classId, set);
  }

  const plannedRows = enrolments
    .filter((e) => e.studentProfile.isActive)
    .map((e) => {
      const level = e.classroom.level;
      const arm = e.classroom.arm;
      const result = latestResult.get(e.studentProfileId) ?? null;
      const releasedTerms = releasedTermsByClass.get(e.classId) ?? new Set<number>();
      const verdict = promotionVerdict({
        yearAverage: result ? result.cumulativeAverage : null,
        passMark: passMarks.get(stageForLevel(level) ?? "") ?? 40,
        termsCounted: result?.termsCounted ?? 0,
        requiredTerms: TERMS_PER_SESSION,
      });

      const academicProposal: PlanRow["academicProposal"] = result ? verdict.propose : "UNKNOWN";

      // A note is carried for anything a human should look at: missing results,
      // an unreleased term, a class that has not finished compiling.
      const notes: string[] = [];
      if (!result) {
        notes.push("No compiled result for this session.");
      } else {
        if (releasedTerms.size < TERMS_PER_SESSION) {
          notes.push(
            `${releasedTerms.size} of ${TERMS_PER_SESSION} term(s) released — the year average may still change.`,
          );
        }
        if (verdict.needsReview) notes.push(verdict.reason);
      }

      const base = {
        studentProfileId: e.studentProfileId,
        displayName: e.studentProfile.displayName,
        studentId: e.studentProfile.studentId,
        currentClassId: e.classId,
        currentClassName: e.classroom.displayName,
        currentLevel: level,
        arm,
        yearAverage: result?.cumulativeAverage ?? null,
        yearGrade: result?.cumulativeGrade ?? null,
        termsCounted: result?.termsCounted ?? 0,
        academicProposal,
        academicNote: notes.length ? notes.join(" ") : null,
      };

      if (isTerminalLevel(level)) {
        return {
          ...base,
          proposedOutcome: EnrolmentOutcome.GRADUATED,
          targetClassId: null,
          targetClassName: null,
          blocker: null,
        };
      }

      const next = nextLevelFor(level);
      if (!next) {
        return {
          ...base,
          proposedOutcome: EnrolmentOutcome.REPEATED,
          targetClassId: e.classId,
          targetClassName: e.classroom.displayName,
          blocker: `No progression is defined for level "${level}".`,
        };
      }

      // The academic verdict decides WHETHER they move up. The class ladder
      // decides WHERE. A student below the pass mark repeats their current
      // class — proposing the next class for them was the old behaviour, and an
      // admin clicking through the plan silently promoted everyone.
      if (academicProposal === "REPEAT") {
        return {
          ...base,
          proposedOutcome: EnrolmentOutcome.REPEATED,
          targetClassId: e.classId,
          targetClassName: e.classroom.displayName,
          blocker: null,
        };
      }

      const target = byLevelArm.get(`${next}::${arm}`);
      if (!target) {
        return {
          ...base,
          // No destination is a rollout problem, not an academic one. The
          // proposal stays "promote to a class we cannot name" and the row is
          // blocked so a human fixes the class list rather than the student
          // being quietly held back.
          proposedOutcome: EnrolmentOutcome.PROMOTED,
          targetClassId: null,
          targetClassName: null,
          blocker: `Class ${next}${arm} does not exist. Create it, or choose a class.`,
        };
      }

      return {
        ...base,
        proposedOutcome: EnrolmentOutcome.PROMOTED,
        targetClassId: target.id,
        targetClassName: target.displayName,
        blocker: null,
      };
    })
    .sort((a, b) => a.currentClassName.localeCompare(b.currentClassName));

  // Project capacity across the WHOLE cohort, not one student at a time: an
  // arm can receive promoted students while its current cohort moves out in the
  // same transaction. Existing active profiles are the occupancy authority;
  // enrolments are only a fallback for unit fixtures without profile rows.
  const occupancy = new Map<string, number>();
  const active = activeProfiles ?? [];
  for (const profile of active) {
    occupancy.set(profile.currentClassId, (occupancy.get(profile.currentClassId) ?? 0) + 1);
  }
  if (active.length === 0) {
    for (const row of enrolments.filter((entry) => entry.studentProfile.isActive)) {
      occupancy.set(row.classId, (occupancy.get(row.classId) ?? 0) + 1);
    }
  }
  const departures = new Map<string, number>();
  const arrivals = new Map<string, number>();
  for (const row of plannedRows) {
    if (row.targetClassId !== row.currentClassId) {
      departures.set(row.currentClassId, (departures.get(row.currentClassId) ?? 0) + 1);
    }
    if (row.targetClassId) {
      arrivals.set(row.targetClassId, (arrivals.get(row.targetClassId) ?? 0) + 1);
    }
  }
  const classById = new Map(classes.map((classroom) => [classroom.id, classroom]));
  for (const [classId, incoming] of arrivals) {
    const classroom = classById.get(classId);
    if (!classroom || classroom.capacity == null) continue;
    const projected = (occupancy.get(classId) ?? 0) - (departures.get(classId) ?? 0) + incoming;
    if (projected <= classroom.capacity) continue;
    for (const row of plannedRows) {
      if (row.targetClassId !== classId || row.blocker) continue;
      row.blocker = `Capacity overflow: ${classroom.displayName} would hold ${projected} students against a capacity of ${classroom.capacity}. Increase capacity or choose another class.`;
    }
  }

  return plannedRows;
}

/** Three terms make a session; used to decide whether a year average is final. */
export const TERMS_PER_SESSION = 3;

/**
 * Pass marks by stage.
 *
 * Read from the school's own stage configuration rather than hard-coded: a
 * primary school that requires 50 must get 50, or the promotion list disagrees
 * with the mark scheme printed on the same child's card. Stages the school has
 * not configured fall back to the ladder default (40, the WAEC E8 floor).
 */
async function resolvePassMarks(schoolId: string): Promise<Map<string, number>> {
  const rows = await prisma.stageConfig.findMany({
    where: { schoolId },
    select: { stage: true, passMark: true },
  });
  return new Map(rows.map((row) => [row.stage as string, row.passMark]));
}

export type CommitResult = {
  promoted: number;
  repeated: number;
  graduated: number;
  withdrawn: number;
  transferred: number;
  /** Subject rows added, re-activated or retired by the rollover. */
  subjectsTouched: number;
  /** Anything an admin should look at afterwards: a level with no catalogue. */
  warnings: string[];
};

/**
 * Validate projected class occupancy under class-row locks before any profile
 * moves. The same complete roster is used to subtract everyone moving out and
 * add everyone moving in, so two arms that swap cohorts do not reject each
 * other transiently; a direct commit cannot bypass the dry-run capacity result.
 */
async function assertPromotionCapacity(params: {
  tx: import("@prisma/client").Prisma.TransactionClient;
  schoolId: string;
  decisions: PromotionDecision[];
}): Promise<void> {
  const targetIds = [
    ...new Set(
      params.decisions
        .filter(
          (decision) =>
            decision.outcome === EnrolmentOutcome.PROMOTED ||
            decision.outcome === EnrolmentOutcome.REPEATED,
        )
        .map((decision) => decision.targetClassId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (!targetIds.length) return;

  const [targetClasses, activeProfiles] = await Promise.all([
    params.tx.schoolClass.findMany({
      where: { schoolId: params.schoolId, id: { in: targetIds }, isActive: true },
      select: { id: true, displayName: true, capacity: true },
    }),
    params.tx.studentProfile.findMany({
      where: { schoolId: params.schoolId, isActive: true },
      select: { id: true, currentClassId: true },
    }),
  ]);
  if (targetClasses.length !== targetIds.length) {
    throw new Error("One or more destination classes are inactive or not found.");
  }
  const finiteClasses = targetClasses.filter((classroom) => classroom.capacity != null);
  if (!finiteClasses.length) return;

  // Indexed once: these two lookups used to be a `.find`/`.some` per decision
  // per profile, which is nine million comparisons for a 3,000-student school.
  const profileById = new Map((activeProfiles ?? []).map((profile) => [profile.id, profile]));
  const sourceIds = params.decisions
    .map((decision) => profileById.get(decision.studentProfileId)?.currentClassId)
    .filter((id): id is string => Boolean(id));
  const lockIds = [...new Set([...targetIds, ...sourceIds])].sort();
  // One statement, in id order, so two concurrent runs cannot deadlock.
  await params.tx.$queryRaw`
    SELECT id FROM "SchoolClass"
    WHERE id IN (${Prisma.join(lockIds)}) AND "schoolId" = ${params.schoolId}
    ORDER BY id
    FOR UPDATE`;

  const occupancy = new Map<string, number>();
  for (const profile of activeProfiles ?? []) {
    occupancy.set(profile.currentClassId, (occupancy.get(profile.currentClassId) ?? 0) + 1);
  }
  for (const decision of params.decisions) {
    const profile = profileById.get(decision.studentProfileId);
    if (!profile) continue;
    occupancy.set(profile.currentClassId, (occupancy.get(profile.currentClassId) ?? 0) - 1);
    if (
      (decision.outcome === EnrolmentOutcome.PROMOTED ||
        decision.outcome === EnrolmentOutcome.REPEATED) &&
      decision.targetClassId
    ) {
      occupancy.set(decision.targetClassId, (occupancy.get(decision.targetClassId) ?? 0) + 1);
    }
  }

  for (const classroom of finiteClasses) {
    const projected = occupancy.get(classroom.id) ?? 0;
    const capacity = classroom.capacity;
    if (capacity !== null && capacity !== undefined && projected > capacity) {
      throw new Error(
        `Class ${classroom.displayName} would exceed capacity (${projected}/${capacity}). Review the promotion plan before committing.`,
      );
    }
  }
}

/**
 * How long the roll-over transaction may run, and how long it may wait for a
 * connection. Prisma's defaults are 5 s and 2 s — the reason a whole-school
 * promotion could never commit. The work below is set-based and takes a few
 * seconds for 3,000 students (measured: see scripts/verify-promotion-scale.ts);
 * the ceiling is generous because a slow disk must not turn the year-end
 * roll-over into a half-hour of retries, and it stays under the 60-second
 * idempotency lease the route holds (lib/idempotency.ts), past which the
 * commit would be refused anyway.
 */
export const PROMOTION_TX_OPTIONS = { maxWait: 15_000, timeout: 55_000 } as const;

/** Largest id list sent in one statement (Postgres caps bind parameters at 65,535). */
const ID_BATCH = 5_000;

function batches<T>(items: T[], size = ID_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const LEAVER_LIFECYCLE: Partial<
  Record<EnrolmentOutcome, import("@prisma/client").StudentLifecycleStatus>
> = {
  GRADUATED: "GRADUATED",
  WITHDRAWN: "WITHDRAWN",
  TRANSFERRED: "TRANSFERRED",
};

/**
 * Apply the reviewed decisions.
 *
 * Everything happens inside one transaction: closing the old enrolments,
 * opening new ones, moving each student's cached currentClassId, and
 * deactivating leavers. Either the whole school rolls over or none of it does.
 *
 * ── Set-based, on purpose ──────────────────────────────────────────────────
 * This used to loop over the decisions doing about eight queries per student
 * inside an interactive transaction with Prisma's default 5-second timeout.
 * Sixty students fitted; a school did not — the transaction was killed
 * part-way ("Transaction already closed") and rolled back, every time. Each
 * step is now one statement per group (per outcome, per destination class),
 * so the number of round trips depends on how many classes there are, not on
 * how many students.
 *
 * ── What "already run" means ───────────────────────────────────────────────
 * It is NOT "the target session has enrolments". Creating next year's session
 * with "enrol all active students" ticked gave every student a target-session
 * row before anyone was promoted, and the old guard then refused the
 * roll-over for ever. A promotion has run for a student when their enrolment
 * in the session being closed is no longer IN_PROGRESS, or a decided
 * PromotionRecord exists for it. A target-session row that is still
 * IN_PROGRESS is a placeholder: it is adopted (moved to the decided class), or
 * removed for a student who is leaving.
 */
export async function commitPromotion(params: {
  schoolId: string;
  fromSessionId: string;
  toSessionId: string;
  decisions: PromotionDecision[];
  actorUserId: string;
  promotionAudit?: {
    plan: Array<PlanRow & { overrideReason?: string | null }>;
    fromSessionLabel: string;
    toSessionLabel: string | null;
  };
  onCommit?: (_tx: Prisma.TransactionClient, _result: CommitResult) => Promise<void>;
}): Promise<CommitResult> {
  const { schoolId, fromSessionId, toSessionId, decisions, actorUserId } = params;

  if (fromSessionId === toSessionId) {
    throw new Error("The target session must be different from the one being closed.");
  }
  if (decisions.length === 0) {
    throw new Error("There are no students to process.");
  }

  // Validate up front, outside the transaction, so a bad payload fails fast
  // and cheaply rather than rolling back a large write.
  const seen = new Set<string>();
  for (const d of decisions) {
    const needsClass =
      d.outcome === EnrolmentOutcome.PROMOTED || d.outcome === EnrolmentOutcome.REPEATED;
    if (needsClass && !d.targetClassId) {
      throw new Error(`A destination class is required for ${d.outcome.toLowerCase()} students.`);
    }
    if (d.outcome === EnrolmentOutcome.IN_PROGRESS) {
      // Not a decision. It used to fall through to the leaver branch and
      // archive the student.
      throw new Error("Every student needs an outcome before the session can be closed.");
    }
    if (seen.has(d.studentProfileId)) {
      throw new Error("A student may have only one lifecycle decision per run.");
    }
    seen.add(d.studentProfileId);
  }

  const result: CommitResult = {
    promoted: 0,
    repeated: 0,
    graduated: 0,
    withdrawn: 0,
    transferred: 0,
    subjectsTouched: 0,
    warnings: [],
  };

  const studentIds = decisions.map((d) => d.studentProfileId);
  const movers = decisions.filter(
    (d) => d.outcome === EnrolmentOutcome.PROMOTED || d.outcome === EnrolmentOutcome.REPEATED,
  );
  const leavers = decisions.filter(
    (d) => d.outcome !== EnrolmentOutcome.PROMOTED && d.outcome !== EnrolmentOutcome.REPEATED,
  );

  await prisma.$transaction(async (tx) => {
    // ── 1. Read the cohort once ──────────────────────────────────────────────
    const outgoingRows: Array<{ studentProfileId: string; classId: string; outcome: string }> =
      [];
    const profileRows: Array<{ id: string; currentClassId: string; userId: string | null }> = [];
    const placeholderRows: Array<{ id: string; studentProfileId: string; outcome: string }> = [];
    let alreadyDecided = 0;
    for (const ids of batches(studentIds)) {
      const [outgoing, profiles, placeholders, decided] = await Promise.all([
        tx.studentEnrolment.findMany({
          where: { schoolId, sessionId: fromSessionId, studentProfileId: { in: ids } },
          select: { studentProfileId: true, classId: true, outcome: true },
        }),
        tx.studentProfile.findMany({
          where: { schoolId, isActive: true, id: { in: ids } },
          select: { id: true, currentClassId: true, userId: true },
        }),
        tx.studentEnrolment.findMany({
          where: { schoolId, sessionId: toSessionId, studentProfileId: { in: ids } },
          select: { id: true, studentProfileId: true, outcome: true },
        }),
        tx.promotionRecord.count({
          where: {
            schoolId,
            fromSessionId,
            studentProfileId: { in: ids },
            decidedAt: { not: null },
          },
        }),
      ]);
      outgoingRows.push(...(outgoing ?? []));
      profileRows.push(...(profiles ?? []));
      placeholderRows.push(...(placeholders ?? []));
      alreadyDecided += decided ?? 0;
    }
    const outgoingByStudent = new Map(outgoingRows.map((row) => [row.studentProfileId, row]));
    const profileByStudent = new Map(profileRows.map((row) => [row.id, row]));
    const placeholderByStudent = new Map(
      placeholderRows.map((row) => [row.studentProfileId, row]),
    );

    // ── 2. Guard against a double run ────────────────────────────────────────
    if (
      alreadyDecided > 0 ||
      outgoingRows.some((row) => row.outcome !== EnrolmentOutcome.IN_PROGRESS)
    ) {
      throw new Error(
        "These students have already been promoted out of this session. This promotion has already been run.",
      );
    }
    if (placeholderRows.some((row) => row.outcome !== EnrolmentOutcome.IN_PROGRESS)) {
      throw new Error(
        "Some of these students already have a completed enrolment in the target session. Choose the session that follows the one being closed.",
      );
    }

    for (const d of decisions) {
      const outgoing = outgoingByStudent.get(d.studentProfileId);
      const profile = profileByStudent.get(d.studentProfileId);
      if (!outgoing || !profile) {
        throw new Error(`Student ${d.studentProfileId} is no longer active in the source session.`);
      }
      if (outgoing.classId !== profile.currentClassId) {
        throw new Error(
          `Student ${d.studentProfileId} has enrolment/profile class drift. Reconcile the class change before promotion.`,
        );
      }
    }

    await assertPromotionCapacity({ tx, schoolId, decisions });

    const now = new Date();

    // ── 3. Close the outgoing enrolments, one statement per outcome ──────────
    //
    // Guarded on IN_PROGRESS and counted: a concurrent run that closed any of
    // these rows first makes the count short and rolls this one back.
    const idsByOutcome = new Map<EnrolmentOutcome, string[]>();
    for (const d of decisions) {
      const list = idsByOutcome.get(d.outcome) ?? [];
      list.push(d.studentProfileId);
      idsByOutcome.set(d.outcome, list);
    }
    let closed = 0;
    for (const [outcome, ids] of idsByOutcome) {
      for (const batch of batches(ids)) {
        const updated = await tx.studentEnrolment.updateMany({
          where: {
            schoolId,
            sessionId: fromSessionId,
            studentProfileId: { in: batch },
            outcome: EnrolmentOutcome.IN_PROGRESS,
          },
          data: { outcome, completedAt: now },
        });
        closed += updated.count;
      }
    }
    if (closed !== decisions.length) {
      throw new Error(
        "Some of these students were promoted by another request at the same time. Nothing was changed — reload the plan.",
      );
    }

    // ── 4. Movers: open (or adopt) the incoming enrolment, move the class ────
    //
    // A repeater keeps the same class — the enrolment row is still created, so
    // the repeated year appears in their history rather than vanishing.
    const idsByTargetClass = new Map<string, string[]>();
    const adoptByTargetClass = new Map<string, string[]>();
    const toOpen: Array<{
      schoolId: string;
      studentProfileId: string;
      classId: string;
      sessionId: string;
      outcome: EnrolmentOutcome;
    }> = [];
    for (const d of movers) {
      const classId = d.targetClassId as string;
      const list = idsByTargetClass.get(classId) ?? [];
      list.push(d.studentProfileId);
      idsByTargetClass.set(classId, list);
      const placeholder = placeholderByStudent.get(d.studentProfileId);
      if (placeholder) {
        const adopt = adoptByTargetClass.get(classId) ?? [];
        adopt.push(placeholder.id);
        adoptByTargetClass.set(classId, adopt);
      } else {
        toOpen.push({
          schoolId,
          studentProfileId: d.studentProfileId,
          classId,
          sessionId: toSessionId,
          outcome: EnrolmentOutcome.IN_PROGRESS,
        });
      }
    }
    for (const data of batches(toOpen, 2_000)) {
      await tx.studentEnrolment.createMany({ data });
    }
    for (const [classId, enrolmentIds] of adoptByTargetClass) {
      for (const batch of batches(enrolmentIds)) {
        await tx.studentEnrolment.updateMany({
          where: { id: { in: batch }, schoolId, sessionId: toSessionId },
          data: { classId },
        });
      }
    }
    for (const [classId, ids] of idsByTargetClass) {
      for (const batch of batches(ids)) {
        await tx.studentProfile.updateMany({
          where: { id: { in: batch }, schoolId },
          data: { currentClassId: classId },
        });
      }
    }

    // Carry the SUBJECTS across with the class.
    //
    // Without this a JSS3 student arrives in SS1 still enrolled in Basic
    // Science: they see no senior exam they are entitled to, appear on no
    // register for one they should be on, and the report card they get a
    // term later is missing half their subjects. A repeater keeps the same
    // level, where the rollover is a no-op.
    const rollover = await rolloverSubjectsForClassChanges({
      tx,
      schoolId,
      moves: movers.map((d) => ({
        studentProfileId: d.studentProfileId,
        // The enrolment being closed is the authority on where they were:
        // it is the same source buildPlan() used to propose this move.
        fromClassId: outgoingByStudent.get(d.studentProfileId)?.classId ?? null,
        toClassId: d.targetClassId as string,
      })),
    });
    result.subjectsTouched += rollover.added + rollover.reactivated + rollover.deactivated;
    for (const entry of rollover.warnings) {
      result.warnings.push(`${entry.studentProfileId}: ${entry.warning}`);
    }

    // ── 5. Leavers ───────────────────────────────────────────────────────────
    //
    // Graduated, withdrawn or transferred: no new enrolment. The profile is
    // soft-deactivated but KEPT for 10+ years, so transcripts and the alumni
    // list still resolve. currentClassId is left pointing at their final class
    // (this is what report cards snapshot anyway).
    const tenYears = new Date(now);
    tenYears.setFullYear(tenYears.getFullYear() + 10);
    const leaverIdsByOutcome = new Map<EnrolmentOutcome, string[]>();
    for (const d of leavers) {
      const list = leaverIdsByOutcome.get(d.outcome) ?? [];
      list.push(d.studentProfileId);
      leaverIdsByOutcome.set(d.outcome, list);
    }
    for (const [outcome, ids] of leaverIdsByOutcome) {
      for (const batch of batches(ids)) {
        await tx.studentProfile.updateMany({
          where: { id: { in: batch }, schoolId },
          data: {
            isActive: false,
            deactivatedAt: now,
            lifecycleStatus: LEAVER_LIFECYCLE[outcome] ?? "ARCHIVED",
            graduatedAt: outcome === EnrolmentOutcome.GRADUATED ? now : undefined,
            dataRetentionUntil: tenYears,
          },
        });
        if (outcome === EnrolmentOutcome.GRADUATED) {
          // The alumni number is derived from each row's own id, which a
          // single updateMany cannot express: "<year>-<last six of the id>".
          await tx.$executeRaw`
            UPDATE "StudentProfile"
            SET "alumniNumber" = ${String(now.getFullYear())} || '-' || RIGHT("id", 6)
            WHERE "schoolId" = ${schoolId} AND "id" IN (${Prisma.join(batch)})`;
        }
      }
    }

    // A leaver who was pre-enrolled in the target session is not in it.
    const strayPlaceholders = leavers
      .map((d) => placeholderByStudent.get(d.studentProfileId)?.id)
      .filter((id): id is string => Boolean(id));
    for (const batch of batches(strayPlaceholders)) {
      await tx.studentEnrolment.deleteMany({
        where: {
          id: { in: batch },
          schoolId,
          sessionId: toSessionId,
          outcome: EnrolmentOutcome.IN_PROGRESS,
        },
      });
    }

    // Close the login too.
    //
    // Deactivating only the profile left the User row active, so a graduate
    // could still sign in — and then hit "No live student profile is linked
    // to this account yet", because every portal lookup filters on isActive.
    // A dead end for every leaver, every year.
    //
    // Released report cards stay verifiable at /verify/report/<number>
    // without a login, so closing the account does not cut them off from
    // their own results.
    const leaverUserIds = leavers
      .map((d) => profileByStudent.get(d.studentProfileId)?.userId)
      .filter((id): id is string => Boolean(id));
    for (const batch of batches(leaverUserIds)) {
      await tx.user.updateMany({
        where: { id: { in: batch }, schoolId },
        // Bumping tokenVersion revokes any session already issued — otherwise
        // a leaver stays signed in on their phone until the token happens to
        // expire.
        data: { isActive: false, tokenVersion: { increment: 1 } },
      });
    }

    for (const d of decisions) {
      if (d.outcome === EnrolmentOutcome.PROMOTED) result.promoted++;
      else if (d.outcome === EnrolmentOutcome.REPEATED) result.repeated++;
      else if (d.outcome === EnrolmentOutcome.GRADUATED) result.graduated++;
      else if (d.outcome === EnrolmentOutcome.WITHDRAWN) result.withdrawn++;
      else result.transferred++;
    }

    await tx.auditLog.create({
      data: {
        schoolId,
        actorUserId,
        action: "SESSION_PROMOTION_COMMITTED",
        entityType: "AcademicSession",
        entityId: toSessionId,
        metadata: {
          fromSessionId,
          toSessionId,
          ...result,
          // The full list is in `result.warnings` for the caller; the audit
          // row keeps a bounded sample so one misconfigured level cannot write
          // a multi-megabyte JSON document.
          warnings: result.warnings.slice(0, 50),
          warningCount: result.warnings.length,
          adoptedPlaceholders: movers.length - toOpen.length,
          removedPlaceholders: strayPlaceholders.length,
        },
      },
    });
    if (params.promotionAudit) {
      await recordPromotionDecisionRows(tx, {
        schoolId,
        fromSessionId,
        toSessionId,
        actorUserId,
        ...params.promotionAudit,
      });
    }
    await params.onCommit?.(tx, result);
  }, PROMOTION_TX_OPTIONS);

  return result;
}

/** Headline counts for the review screen. */
export function summarisePlan(rows: PlanRow[]) {
  return {
    total: rows.length,
    promoting: rows.filter((r) => r.proposedOutcome === EnrolmentOutcome.PROMOTED).length,
    graduating: rows.filter((r) => r.proposedOutcome === EnrolmentOutcome.GRADUATED).length,
    repeating: rows.filter((r) => r.proposedOutcome === EnrolmentOutcome.REPEATED).length,
    blocked: rows.filter((r) => r.blocker !== null).length,
    /** Students whose year's results are missing or not yet released. */
    needingReview: rows.filter((r) => r.academicNote != null).length,
    // `== null` deliberately: a row assembled before these fields existed has
    // `undefined`, and must count as "no result" rather than slipping through.
    withoutResults: rows.filter((r) => r.yearAverage == null).length,
  };
}

/**
 * Map the evidence's proposal onto a stored status.
 *
 * `academicProposal` is what the year's results alone suggest and is worded as
 * a verb — PROMOTE / REPEAT / GRADUATE / UNKNOWN — so it cannot be fed to
 * statusFor(), whose input is an EnrolmentOutcome. Translating here keeps the
 * two vocabularies from bleeding into each other.
 */
function statusForProposal(proposal: PlanRow["academicProposal"]): PromotionStatus | null {
  switch (proposal) {
    case "PROMOTE":
      return PromotionStatus.PROMOTED;
    case "REPEAT":
      return PromotionStatus.REPEATED;
    case "GRADUATE":
      return PromotionStatus.GRADUATED;
    default:
      return null;
  }
}

/** Map the academic outcome onto the stored promotion status. */
function statusFor(outcome: EnrolmentOutcome) {
  switch (outcome) {
    case EnrolmentOutcome.PROMOTED:
      return PromotionStatus.PROMOTED;
    case EnrolmentOutcome.REPEATED:
      return PromotionStatus.REPEATED;
    case EnrolmentOutcome.GRADUATED:
      return PromotionStatus.GRADUATED;
    case EnrolmentOutcome.WITHDRAWN:
      return PromotionStatus.WITHDRAWN;
    case EnrolmentOutcome.TRANSFERRED:
      return PromotionStatus.TRANSFERRED;
    default:
      return PromotionStatus.PENDING;
  }
}

/**
 * Record what was decided, and why, for every student in a run.
 *
 * Separate from the enrolment writes because it is the part a parent, an
 * auditor or next year's form teacher asks about: "on what average was this
 * child promoted, and did anyone override it?" One row per student per session,
 * UPSERTed so re-running a preview does not create duplicates.
 */
type PromotionAuditParams = {
  schoolId: string;
  fromSessionId: string;
  toSessionId: string | null;
  actorUserId: string;
  /** The reviewed plan rows, with any admin overrides already applied. */
  plan: Array<PlanRow & { overrideReason?: string | null }>;
  fromSessionLabel: string;
  toSessionLabel: string | null;
};

/**
 * Write the per-student decision records using the caller's transaction.
 *
 * One row per student per session. A row that already exists (a repair tool
 * re-recording a decision) is updated; the rest are inserted in bulk — the
 * old one-upsert-per-student loop was a third of the round trips that kept a
 * whole-school promotion from finishing.
 */
async function recordPromotionDecisionRows(
  tx: Prisma.TransactionClient,
  params: PromotionAuditParams,
): Promise<void> {
  const now = new Date();
  const payloads = params.plan.map((row) => {
    const status = statusFor(row.proposedOutcome);
    // An override is only recorded when the final call differs from what the
    // results alone proposed. Silently writing "override" on every row would
    // destroy the audit signal.
    const proposedStatus =
      row.academicProposal === "UNKNOWN" ? null : statusForProposal(row.academicProposal);
    const isOverride = proposedStatus !== null && proposedStatus !== status;
    return {
      schoolId: params.schoolId,
      studentProfileId: row.studentProfileId,
      fromSessionId: params.fromSessionId,
      fromSessionLabel: params.fromSessionLabel,
      toSessionId: params.toSessionId,
      toSessionLabel: params.toSessionLabel,
      fromClassId: row.currentClassId,
      fromClassName: row.currentClassName,
      toClassId: row.targetClassId ?? null,
      toClassName: row.targetClassName ?? null,
      status,
      yearAverage: row.yearAverage,
      yearGrade: row.yearGrade,
      isOverride,
      proposedStatus,
      overrideReason: isOverride ? (row.overrideReason ?? "Changed by an administrator.") : null,
      decidedByUserId: params.actorUserId,
      decidedAt: now,
      blocker: row.blocker,
    };
  });

  const existing = new Set<string>();
  for (const ids of batches(payloads.map((payload) => payload.studentProfileId))) {
    const rows = await tx.promotionRecord.findMany({
      where: {
        schoolId: params.schoolId,
        fromSessionId: params.fromSessionId,
        studentProfileId: { in: ids },
      },
      select: { studentProfileId: true },
    });
    for (const row of rows ?? []) existing.add(row.studentProfileId);
  }

  const fresh = payloads.filter((payload) => !existing.has(payload.studentProfileId));
  for (const data of batches(fresh, 1_000)) {
    await tx.promotionRecord.createMany({ data });
  }
  for (const payload of payloads) {
    if (!existing.has(payload.studentProfileId)) continue;
    await tx.promotionRecord.update({
      where: {
        studentProfileId_fromSessionId: {
          studentProfileId: payload.studentProfileId,
          fromSessionId: params.fromSessionId,
        },
      },
      data: payload,
    });
  }
}

/**
 * Record what was decided, and why, for every student in a run. The main
 * promotion service calls the same helper inside its transaction; this
 * standalone entry point remains for audited repair/reconciliation tools.
 */
export async function recordPromotionDecisions(params: PromotionAuditParams): Promise<void> {
  await prisma.$transaction(
    (tx) => recordPromotionDecisionRows(tx, params),
    PROMOTION_TX_OPTIONS,
  );
}
