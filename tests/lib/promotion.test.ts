import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockPrisma } from "../setup";

/**
 * End-of-session promotion.
 *
 * This is the most destructive operation in the product: it moves every student
 * at once. A mistake here is not a rendering glitch — it puts a cohort in the
 * wrong class, or loses the record of where they were, and there is no way to
 * reconstruct it afterwards.
 */

const SCHOOL = "school_1";
const SESSION_A = "sess_2026";
const SESSION_B = "sess_2027";

const CLASSES = [
  { id: "c_jss1a", displayName: "JSS1A", level: "JSS1", arm: "A" },
  { id: "c_jss1b", displayName: "JSS1B", level: "JSS1", arm: "B" },
  { id: "c_jss2a", displayName: "JSS2A", level: "JSS2", arm: "A" },
  { id: "c_ss3a", displayName: "SS3A", level: "SS3", arm: "A" },
];

function enrolment(id: string, classroom: (typeof CLASSES)[number], active = true) {
  return {
    studentProfileId: id,
    classId: classroom.id,
    studentProfile: { id, displayName: `Student ${id}`, studentId: `YKC/${id}`, isActive: active },
    classroom,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.schoolClass.findMany.mockImplementation(async (args: unknown) => {
    const ids = (args as { where?: { id?: { in?: string[] } } }).where?.id?.in;
    return ids ? CLASSES.filter((classroom) => ids.includes(classroom.id)) : CLASSES;
  });
});

describe("buildPlan", () => {
  it("moves a student to the same arm of the next level", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("PROMOTED");
    expect(row.targetClassName).toBe("JSS2A");
    expect(row.blocker).toBeNull();
  });

  it("graduates the terminal year instead of promoting it", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s2", CLASSES[3])]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("GRADUATED");
    expect(row.targetClassId).toBeNull();
  });

  it("blocks a promotion dry-run when the destination would overflow its capacity", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("moving", CLASSES[0])]);
    mockPrisma.schoolClass.findMany.mockResolvedValue(
      CLASSES.map((classroom) =>
        classroom.id === "c_jss2a" ? { ...classroom, capacity: 1 } : classroom,
      ),
    );
    mockPrisma.studentProfile.findMany.mockResolvedValue([
      { id: "moving", currentClassId: "c_jss1a" },
      { id: "already-there", currentClassId: "c_jss2a" },
    ]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.targetClassId).toBe("c_jss2a");
    expect(row.blocker).toMatch(
      /Capacity overflow: JSS2A would hold 2 students against a capacity of 1/,
    );
  });

  it("flags a missing destination rather than dropping the student elsewhere", async () => {
    // JSS1B exists but JSS2B does not. Quietly using JSS2A would scatter an
    // arm across the school with nothing to show it happened.
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s3", CLASSES[1])]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.targetClassId).toBeNull();
    expect(row.blocker).toMatch(/JSS2B/);
  });

  it("flags an unknown level instead of graduating it by accident", async () => {
    const odd = { id: "c_x", displayName: "Nursery2A", level: "Nursery2", arm: "A" };
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s4", odd)]);
    mockPrisma.schoolClass.findMany.mockResolvedValue([...CLASSES, odd]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    // Must NOT be GRADUATED — that would deactivate a child still in school.
    expect(row.proposedOutcome).not.toBe("GRADUATED");
    expect(row.blocker).toMatch(/progression/i);
  });

  it("skips students whose profile is inactive", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([
      enrolment("s5", CLASSES[0], false),
      enrolment("s6", CLASSES[0], true),
    ]);

    const { buildPlan } = await import("@/lib/promotion");
    const rows = await buildPlan(SCHOOL, SESSION_A);
    expect(rows).toHaveLength(1);
    expect(rows[0].studentProfileId).toBe("s6");
  });

  it("only considers enrolments still in progress", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([]);

    const { buildPlan } = await import("@/lib/promotion");
    await buildPlan(SCHOOL, SESSION_A);

    const where = mockPrisma.studentEnrolment.findMany.mock.calls[0][0].where;
    expect(where.outcome).toBe("IN_PROGRESS");
    expect(where.sessionId).toBe(SESSION_A);
    expect(where.schoolId).toBe(SCHOOL);
  });
});

describe("buildPlan with compiled results", () => {
  function result(
    studentProfileId: string,
    average: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      studentProfileId,
      termIndex: 3,
      cumulativeAverage: average,
      cumulativeGrade: "B3",
      termsCounted: 3,
      ...overrides,
    };
  }

  it("repeats a student whose year average is below the pass mark", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([result("s1", 32)]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("REPEATED");
    // A repeater stays in their own class — not the next level's same arm.
    expect(row.targetClassId).toBe(CLASSES[0].id);
  });

  it("still proposes the next class for a student who passed", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([result("s1", 71)]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("PROMOTED");
    expect(row.targetClassName).toBe("JSS2A");
    expect(row.yearAverage).toBe(71);
  });

  it("uses the school's own pass mark for the student's stage", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([result("s1", 45)]);
    // This school requires 50 for its junior secondary stage.
    mockPrisma.stageConfig.findMany.mockResolvedValue([
      { stage: "JUNIOR_SECONDARY", passMark: 50 },
    ] as never);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("REPEATED");
  });

  it("flags a student with no compiled result rather than guessing", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.yearAverage).toBeNull();
    expect(row.academicProposal).toBe("UNKNOWN");
    expect(row.academicNote).toMatch(/no compiled result/i);
  });

  it("warns when fewer than three terms have been released", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([result("s1", 80, { termsCounted: 1 })]);
    mockPrisma.classTermResult.findMany.mockResolvedValue([
      { classId: CLASSES[0].id, termIndex: 1 },
    ] as never);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.academicNote).toMatch(/1 of 3/);
  });

  it("takes the most recent term's cumulative figure", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.termResult.findMany.mockResolvedValue([
      result("s1", 55, { termIndex: 2, cumulativeAverage: 55 }),
      result("s1", 68, { termIndex: 3, cumulativeAverage: 68 }),
    ]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.yearAverage).toBe(68);
    expect(row.termsCounted).toBe(3);
  });

  it("graduates a terminal class whatever the average", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s2", CLASSES[3])]);
    mockPrisma.termResult.findMany.mockResolvedValue([result("s2", 20)]);

    const { buildPlan } = await import("@/lib/promotion");
    const [row] = await buildPlan(SCHOOL, SESSION_A);

    expect(row.proposedOutcome).toBe("GRADUATED");
  });

  it("reads results for the session being closed, not the current one", async () => {
    mockPrisma.studentEnrolment.findMany.mockResolvedValue([enrolment("s1", CLASSES[0])]);
    mockPrisma.academicSession.findFirst.mockResolvedValue({ label: "2025/2026" });

    const { buildPlan } = await import("@/lib/promotion");
    await buildPlan(SCHOOL, SESSION_A);

    const call = mockPrisma.termResult.findMany.mock.calls[0] as unknown as [
      { where: { sessionLabel: string } },
    ];
    expect(call[0].where.sessionLabel).toBe("2025/2026");
  });
});

describe("summarisePlan", () => {
  it("counts each proposed outcome and any blockers", async () => {
    const { summarisePlan } = await import("@/lib/promotion");
    const rows = [
      { proposedOutcome: "PROMOTED", blocker: null },
      { proposedOutcome: "PROMOTED", blocker: "missing class" },
      { proposedOutcome: "GRADUATED", blocker: null },
      { proposedOutcome: "REPEATED", blocker: null },
    ] as never;

    expect(summarisePlan(rows)).toEqual({
      total: 4,
      promoting: 2,
      graduating: 1,
      repeating: 1,
      blocked: 1,
      // None of these synthetic rows carries a year average, which is exactly
      // the case the summary must surface: a plan built without result evidence
      // needs a human, not a click-through.
      needingReview: 0,
      withoutResults: 4,
    });
  });
});

describe("commitPromotion", () => {
  const base = {
    schoolId: SCHOOL,
    fromSessionId: SESSION_A,
    toSessionId: SESSION_B,
    actorUserId: "u_admin",
  };

  type Student = { id: string; classId: string; userId?: string | null; outcome?: string };

  /**
   * Stage a cohort the way the set-based commit reads it: one findMany for the
   * outgoing enrolments, one for the profiles, one for target-session
   * placeholders, and a count of already-decided PromotionRecords.
   */
  function cohort(
    students: Student[],
    opts: { placeholders?: Array<{ id: string; studentProfileId: string; outcome?: string }> } = {},
  ) {
    mockPrisma.studentEnrolment.findMany.mockImplementation(async (args: unknown) => {
      const where = (args as { where: { sessionId: string } }).where;
      if (where.sessionId === SESSION_A) {
        return students.map((s) => ({
          studentProfileId: s.id,
          classId: s.classId,
          outcome: s.outcome ?? "IN_PROGRESS",
        }));
      }
      return (opts.placeholders ?? []).map((p) => ({ outcome: "IN_PROGRESS", ...p }));
    });
    mockPrisma.studentProfile.findMany.mockResolvedValue(
      students.map((s) => ({
        id: s.id,
        currentClassId: s.classId,
        userId: s.userId === undefined ? `u_${s.id}` : s.userId,
      })),
    );
  }

  const countOf = async (args: unknown) => {
    const where = (args as { where: { studentProfileId?: { in: string[] }; id?: { in: string[] } } })
      .where;
    return { count: (where.studentProfileId?.in ?? where.id?.in ?? []).length };
  };

  beforeEach(() => {
    mockPrisma.promotionRecord.count.mockResolvedValue(0);
    mockPrisma.studentEnrolment.updateMany.mockImplementation(countOf);
    mockPrisma.studentEnrolment.createMany.mockImplementation(async (args: unknown) => ({
      count: (args as { data: unknown[] }).data.length,
    }));
    mockPrisma.studentEnrolment.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.studentProfile.updateMany.mockImplementation(countOf);
    mockPrisma.user.updateMany.mockImplementation(countOf);
    mockPrisma.$executeRaw.mockResolvedValue(0);
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.subject.findMany.mockResolvedValue([]);
    mockPrisma.studentSubject.findMany.mockResolvedValue([]);
    mockPrisma.studentSubject.createMany.mockResolvedValue({ count: 0 });
    mockPrisma.studentSubject.updateMany.mockResolvedValue({ count: 0 });
  });

  it("refuses to promote a session into itself", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        toSessionId: SESSION_A,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/different from the one being closed/i);
  });

  it("rechecks destination capacity under class locks before applying a promotion", async () => {
    cohort([{ id: "moving", classId: "c_jss1a" }]);
    mockPrisma.schoolClass.findMany.mockResolvedValue([
      { id: "c_jss2a", displayName: "JSS2A", capacity: 1 },
    ]);
    mockPrisma.studentProfile.findMany.mockResolvedValue([
      { id: "moving", currentClassId: "c_jss1a", userId: null },
      { id: "already-there", currentClassId: "c_jss2a", userId: null },
    ]);

    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "moving", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/would exceed capacity/i);
    expect(mockPrisma.studentEnrolment.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.studentEnrolment.createMany).not.toHaveBeenCalled();
  });

  it("refuses an empty decision list", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(commitPromotion({ ...base, decisions: [] })).rejects.toThrow(/no students/i);
  });

  it("refuses a promotion with no destination class", async () => {
    // Without this the student would be written with an undefined classId.
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: null }],
      }),
    ).rejects.toThrow(/destination class is required/i);
  });

  it("refuses a repeat with no destination class", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "REPEATED" }],
      }),
    ).rejects.toThrow(/destination class is required/i);
  });

  it("refuses a decision that is not an outcome, instead of archiving the student", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "IN_PROGRESS" as never }],
      }),
    ).rejects.toThrow(/needs an outcome/i);
  });

  it("refuses two decisions for one student", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [
          { studentProfileId: "s1", outcome: "GRADUATED" },
          { studentProfileId: "s1", outcome: "WITHDRAWN" },
        ],
      }),
    ).rejects.toThrow(/only one lifecycle decision/i);
  });

  it("validates before opening a transaction, so a bad payload is cheap", async () => {
    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED" }],
      }),
    ).rejects.toThrow();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a second run once an outgoing enrolment has been closed", async () => {
    // Running twice would create a duplicate year in every student's history.
    cohort([{ id: "s1", classId: "c_jss1a", outcome: "PROMOTED" }]);

    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/already been run/i);
    expect(mockPrisma.studentEnrolment.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a second run once a decision has been recorded", async () => {
    cohort([{ id: "s1", classId: "c_jss1a" }]);
    mockPrisma.promotionRecord.count.mockResolvedValue(1);

    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/already been run/i);
  });

  it("does NOT treat a pre-enrolled placeholder as a finished run: it adopts it", async () => {
    // "Enrol all active students" on the new session used to block the
    // roll-over for ever.
    cohort([{ id: "s1", classId: "c_jss1a" }], {
      placeholders: [{ id: "enr_placeholder", studentProfileId: "s1" }],
    });

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
    });

    expect(res.promoted).toBe(1);
    expect(mockPrisma.studentEnrolment.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.studentEnrolment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["enr_placeholder"] }, schoolId: SCHOOL, sessionId: SESSION_B },
      data: { classId: "c_jss2a" },
    });
  });

  it("rolls back when another request closed some of the rows first", async () => {
    cohort([{ id: "s1", classId: "c_jss1a" }]);
    mockPrisma.studentEnrolment.updateMany.mockResolvedValueOnce({ count: 0 });

    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/another request/i);
    expect(mockPrisma.studentEnrolment.createMany).not.toHaveBeenCalled();
  });

  it("refuses a student whose profile class has drifted from the enrolment", async () => {
    cohort([{ id: "s1", classId: "c_jss1a" }]);
    mockPrisma.studentProfile.findMany.mockResolvedValue([
      { id: "s1", currentClassId: "c_jss1b", userId: null },
    ]);

    const { commitPromotion } = await import("@/lib/promotion");
    await expect(
      commitPromotion({
        ...base,
        decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
      }),
    ).rejects.toThrow(/drift/i);
  });

  it("closes the old enrolment, opens a new one and moves the cached class", async () => {
    cohort([{ id: "s1", classId: "c_jss1a" }]);

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
    });

    expect(res.promoted).toBe(1);

    // Outgoing enrolment stamped with its outcome — this is the history row.
    const closed = mockPrisma.studentEnrolment.updateMany.mock.calls[0][0];
    expect(closed.where.sessionId).toBe(SESSION_A);
    expect(closed.where.outcome).toBe("IN_PROGRESS");
    expect(closed.data.outcome).toBe("PROMOTED");
    expect(closed.data.completedAt).toBeInstanceOf(Date);

    // Incoming enrolment created rather than the old row being edited.
    const [opened] = mockPrisma.studentEnrolment.createMany.mock.calls[0][0].data;
    expect(opened.sessionId).toBe(SESSION_B);
    expect(opened.classId).toBe("c_jss2a");
    expect(opened.outcome).toBe("IN_PROGRESS");

    expect(mockPrisma.studentProfile.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s1"] }, schoolId: SCHOOL },
      data: { currentClassId: "c_jss2a" },
    });
  });

  it("gives a repeater a fresh enrolment in the SAME class", async () => {
    // The repeated year must still appear in their history, not be skipped.
    cohort([{ id: "s1", classId: "c_jss1a" }]);

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s1", outcome: "REPEATED", targetClassId: "c_jss1a" }],
    });

    expect(res.repeated).toBe(1);
    expect(res.promoted).toBe(0);
    expect(mockPrisma.studentEnrolment.createMany.mock.calls[0][0].data[0].classId).toBe(
      "c_jss1a",
    );
  });

  it("deactivates a graduate without creating a new enrolment", async () => {
    cohort([{ id: "s9", classId: "c_ss3a", userId: "u9" }]);

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s9", outcome: "GRADUATED" }],
    });

    expect(res.graduated).toBe(1);
    // No enrolment in the new session — they have left.
    expect(mockPrisma.studentEnrolment.createMany).not.toHaveBeenCalled();
    // Profile kept, just inactive, so transcripts still resolve. Graduation
    // also stamps the alumni lifecycle fields and the 10-year retention date.
    expect(mockPrisma.studentProfile.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s9"] }, schoolId: SCHOOL },
      data: expect.objectContaining({
        isActive: false,
        deactivatedAt: expect.any(Date),
        lifecycleStatus: "GRADUATED",
        graduatedAt: expect.any(Date),
        dataRetentionUntil: expect.any(Date),
      }),
    });
    // The alumni number is set per row in SQL from each id.
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
    // ...and the LOGIN is closed too. Deactivating only the profile left the
    // User row active, so a graduate could still sign in and then hit "No live
    // student profile is linked to this account yet" — a dead end for every
    // leaver, every year.
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["u9"] }, schoolId: SCHOOL },
      data: { isActive: false, tokenVersion: { increment: 1 } },
    });
  });

  it("revokes an existing session so a leaver is signed out, not just blocked", async () => {
    cohort([{ id: "s9", classId: "c_ss3a", userId: "u9" }]);

    const { commitPromotion } = await import("@/lib/promotion");
    await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s9", outcome: "GRADUATED" }],
    });

    // Without the tokenVersion bump they stay signed in on their phone until
    // the token happens to expire.
    const call = mockPrisma.user.updateMany.mock.calls[0][0];
    expect(call.data.tokenVersion).toEqual({ increment: 1 });
  });

  it("does not attempt a user update for a student with no login", async () => {
    // Plenty of younger students have a profile but no account of their own.
    cohort([{ id: "s9", classId: "c_ss3a", userId: null }]);

    const { commitPromotion } = await import("@/lib/promotion");
    await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s9", outcome: "GRADUATED" }],
    });

    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("removes a leaver's pre-enrolment in the target session", async () => {
    cohort([{ id: "s9", classId: "c_ss3a" }], {
      placeholders: [{ id: "enr_stray", studentProfileId: "s9" }],
    });

    const { commitPromotion } = await import("@/lib/promotion");
    await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s9", outcome: "WITHDRAWN" }],
    });

    expect(mockPrisma.studentEnrolment.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["enr_stray"] },
        schoolId: SCHOOL,
        sessionId: SESSION_B,
        outcome: "IN_PROGRESS",
      },
    });
  });

  it("treats withdrawn and transferred as leavers too", async () => {
    cohort([
      { id: "s1", classId: "c_jss1a" },
      { id: "s2", classId: "c_jss1a" },
    ]);

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: [
        { studentProfileId: "s1", outcome: "WITHDRAWN" },
        { studentProfileId: "s2", outcome: "TRANSFERRED" },
      ],
    });

    expect(res.withdrawn).toBe(1);
    expect(res.transferred).toBe(1);
    expect(mockPrisma.studentEnrolment.createMany).not.toHaveBeenCalled();
  });

  it("runs everything inside one transaction and writes an audit entry", async () => {
    // A partial rollover would leave half a school promoted with no way to
    // tell which half.
    cohort([{ id: "s1", classId: "c_jss1a" }]);

    const { commitPromotion, PROMOTION_TX_OPTIONS } = await import("@/lib/promotion");
    await commitPromotion({
      ...base,
      decisions: [{ studentProfileId: "s1", outcome: "PROMOTED", targetClassId: "c_jss2a" }],
    });

    expect(mockPrisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      PROMOTION_TX_OPTIONS,
    );
    const audit = mockPrisma.auditLog.create.mock.calls[0][0];
    expect(audit.data.action).toBe("SESSION_PROMOTION_COMMITTED");
    expect(audit.data.metadata.fromSessionId).toBe(SESSION_A);
  });

  it("does a constant number of writes however many students move", async () => {
    // The old per-student loop timed out the transaction for a whole school.
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, classId: "c_jss1a" }));
    cohort(many);

    const { commitPromotion } = await import("@/lib/promotion");
    const res = await commitPromotion({
      ...base,
      decisions: many.map((s) => ({
        studentProfileId: s.id,
        outcome: "PROMOTED" as const,
        targetClassId: "c_jss2a",
      })),
    });

    expect(res.promoted).toBe(300);
    expect(mockPrisma.studentEnrolment.createMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.studentEnrolment.updateMany).toHaveBeenCalledTimes(1);
  });
});
