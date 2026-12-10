import { AttendanceStatus } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getTeacherContext } from "@/lib/teacher-context";
import { resolveCurrentLabels } from "@/lib/academic-session";
import { summariseGradebook } from "@/lib/teacher-analytics";

export const dynamic = "force-dynamic";

/**
 * GET — the signed-in teacher's own analytics.
 *
 * Read-only and scoped by `teacherProfileId`: a teacher sees figures for the
 * gradebooks, exams and attendance sessions they own, never a colleague's.
 *
 * The original fields (`attendance`, `exams`, `gradebooks[].avgScore` …) are
 * unchanged because the mobile app reads them. `term` and
 * `gradebooks[].summary` were added for /teacher/analytics, which used to show
 * hard-coded numbers instead of calling this route at all.
 */
export async function GET() {
  const ctx = await getTeacherContext();
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [attendanceSessions, examStats, gradebooks, term] = await Promise.all([
    prisma.attendanceSession.findMany({
      take: 200,
      where: {
        teacherProfileId: ctx.profile.id,
        sessionDate: { gte: thirtyDaysAgo },
      },
      include: {
        classroom: { select: { displayName: true } },
        entries: { select: { status: true } },
      },
    }),
    prisma.exam.findMany({
      take: 200,
      where: { teacherProfileId: ctx.profile.id },
      include: {
        classroom: { select: { displayName: true } },
        attempts: { select: { totalScore: true } },
      },
    }),
    prisma.subjectGradebook.findMany({
      take: 200,
      where: { teacherProfileId: ctx.profile.id, schoolId: ctx.user.schoolId },
      orderBy: [{ sessionLabel: "desc" }, { updatedAt: "desc" }],
      include: {
        classroom: { select: { displayName: true } },
        entries: {
          select: {
            ca1: true,
            ca2: true,
            midterm: true,
            assignment: true,
            exam: true,
            total: true,
            grade: true,
            studentProfile: { select: { displayName: true } },
          },
        },
      },
    }),
    resolveCurrentLabels(ctx.user.schoolId),
  ]);

  // Attendance analytics
  let totalPresent = 0;
  let totalEntries = 0;
  const byClass: Record<string, { present: number; total: number }> = {};

  for (const session of attendanceSessions) {
    const present = session.entries.filter((e) => e.status === AttendanceStatus.PRESENT).length;
    const total = session.entries.length;
    totalPresent += present;
    totalEntries += total;

    const name = session.classroom.displayName;
    if (!byClass[name]) byClass[name] = { present: 0, total: 0 };
    byClass[name].present += present;
    byClass[name].total += total;
  }

  // Exam analytics
  const examByClass = examStats.map((e) => {
    const maxMarks = Math.max(1, e.totalMarks);
    const avgScore =
      e.attempts.length > 0
        ? Math.round(
            e.attempts.reduce((sum, a) => sum + (a.totalScore / maxMarks) * 100, 0) /
              e.attempts.length,
          )
        : null;

    return {
      title: e.title,
      className: e.classroom.displayName,
      attempts: e.attempts.length,
      avgScore,
      sessionLabel: e.sessionLabel,
      status: e.status,
    };
  });

  return NextResponse.json({
    teacher: {
      displayName: ctx.profile.displayName,
      formClassName: ctx.formClassName,
    },
    attendance: {
      overallRate: totalEntries > 0 ? Math.round((totalPresent / totalEntries) * 100) : null,
      totalSessions: attendanceSessions.length,
      byClass: Object.entries(byClass).map(([name, data]) => ({
        className: name,
        rate: data.total > 0 ? Math.round((data.present / data.total) * 100) : null,
        sessions: data.total,
      })),
    },
    exams: examByClass,
    term: {
      sessionLabel: term.sessionLabel,
      termLabel: term.termLabel,
      /** True when the school has not set a term and the labels are a calendar guess. */
      isEstimated: term.source === "CALENDAR",
    },
    gradebooks: gradebooks.map((g) => ({
      id: g.id,
      subject: g.subjectName,
      className: g.classroom.displayName,
      sessionLabel: g.sessionLabel,
      termLabel: g.termLabel,
      status: g.status,
      summary: summariseGradebook(
        g.entries.map((entry) => ({
          ca1: entry.ca1,
          ca2: entry.ca2,
          midterm: entry.midterm,
          assignment: entry.assignment,
          exam: entry.exam,
          total: entry.total,
          grade: entry.grade,
          studentName: entry.studentProfile.displayName,
        })),
      ),
      entryCount: g.entries.length,
      avgScore:
        g.entries.length > 0
          ? Math.round(g.entries.reduce((sum, e) => sum + (e.total || 0), 0) / g.entries.length)
          : null,
    })),
  });
}
