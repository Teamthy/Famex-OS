/**
 * Pure helpers behind /teacher/analytics.
 *
 * Deliberately prisma-free so the API route, the client page and the unit
 * tests can all share them. Every figure the analytics page shows is derived
 * here from real gradebook entries — the page used to print literals ("76%",
 * "89%", "24 tests") that had no source at all.
 *
 * ── What counts as "scored" ────────────────────────────────────────────────
 * Opening a gradebook creates an entry per student with every component at 0.
 * Averaging those in would drag a class that has only been half marked down
 * to a number that describes nobody, so an entry counts only once at least one
 * component is above zero. The un-scored remainder is reported separately
 * (`studentCount - scoredCount`) rather than hidden.
 */

export const GRADE_BANDS = ["A1", "B2", "B3", "C4", "C5", "C6", "D7", "E8", "F9"] as const;
export type GradeBand = (typeof GRADE_BANDS)[number];

/** Mirrors SCORE_LIMITS in lib/gradebook.ts (which cannot be imported client-side). */
export const COMPONENT_MAX = { ca1: 10, ca2: 10, midterm: 10, assignment: 10, exam: 60 } as const;
export type ScoreComponent = keyof typeof COMPONENT_MAX;
export const COMPONENT_LABELS: Record<ScoreComponent, string> = {
  ca1: "CA 1",
  ca2: "CA 2",
  midterm: "Mid-term",
  assignment: "Assignment",
  exam: "Exam",
};

/** WAEC pass line used everywhere else in the product (E8 and above). */
export const PASS_MARK = 40;

export type AnalyticsEntry = {
  ca1: number;
  ca2: number;
  midterm: number;
  assignment: number;
  exam: number;
  total: number;
  grade: string;
  studentName?: string | null;
};

export type GradebookSummary = {
  studentCount: number;
  scoredCount: number;
  /** Sum of `total` across scored entries — kept so groups can be re-averaged exactly. */
  totalSum: number;
  passCount: number;
  average: number | null;
  passRate: number | null;
  grades: Record<GradeBand, number>;
  /** Sum per component across scored entries. */
  componentSums: Record<ScoreComponent, number>;
  topStudent: { name: string; total: number } | null;
};

function emptyGrades(): Record<GradeBand, number> {
  return { A1: 0, B2: 0, B3: 0, C4: 0, C5: 0, C6: 0, D7: 0, E8: 0, F9: 0 };
}

function emptyComponents(): Record<ScoreComponent, number> {
  return { ca1: 0, ca2: 0, midterm: 0, assignment: 0, exam: 0 };
}

function isScored(entry: AnalyticsEntry) {
  return (
    entry.total > 0 ||
    entry.ca1 > 0 ||
    entry.ca2 > 0 ||
    entry.midterm > 0 ||
    entry.assignment > 0 ||
    entry.exam > 0
  );
}

export function summariseGradebook(entries: AnalyticsEntry[]): GradebookSummary {
  const grades = emptyGrades();
  const componentSums = emptyComponents();
  let scoredCount = 0;
  let totalSum = 0;
  let passCount = 0;
  let topStudent: GradebookSummary["topStudent"] = null;

  for (const entry of entries) {
    if (!isScored(entry)) continue;
    scoredCount += 1;
    totalSum += entry.total;
    if (entry.total >= PASS_MARK) passCount += 1;
    const band = (GRADE_BANDS as readonly string[]).includes(entry.grade)
      ? (entry.grade as GradeBand)
      : "F9";
    grades[band] += 1;
    for (const key of Object.keys(componentSums) as ScoreComponent[]) {
      componentSums[key] += entry[key];
    }
    if (entry.studentName && (!topStudent || entry.total > topStudent.total)) {
      topStudent = { name: entry.studentName, total: entry.total };
    }
  }

  return {
    studentCount: entries.length,
    scoredCount,
    totalSum,
    passCount,
    average: scoredCount ? Math.round(totalSum / scoredCount) : null,
    passRate: scoredCount ? Math.round((passCount / scoredCount) * 100) : null,
    grades,
    componentSums,
    topStudent,
  };
}

/** Combine several gradebooks into one headline summary (weighted by students, not by class). */
export function combineSummaries(
  summaries: GradebookSummary[],
): Omit<GradebookSummary, "topStudent"> {
  const grades = emptyGrades();
  const componentSums = emptyComponents();
  let studentCount = 0;
  let scoredCount = 0;
  let totalSum = 0;
  let passCount = 0;
  for (const summary of summaries) {
    studentCount += summary.studentCount;
    scoredCount += summary.scoredCount;
    totalSum += summary.totalSum;
    passCount += summary.passCount;
    for (const band of GRADE_BANDS) grades[band] += summary.grades[band];
    for (const key of Object.keys(componentSums) as ScoreComponent[]) {
      componentSums[key] += summary.componentSums[key];
    }
  }
  return {
    studentCount,
    scoredCount,
    totalSum,
    passCount,
    average: scoredCount ? Math.round(totalSum / scoredCount) : null,
    passRate: scoredCount ? Math.round((passCount / scoredCount) * 100) : null,
    grades,
    componentSums,
  };
}

/** Average of one component as a percentage of its maximum mark. */
export function componentPercent(
  summary: Pick<GradebookSummary, "componentSums" | "scoredCount">,
  component: ScoreComponent,
): number | null {
  if (!summary.scoredCount) return null;
  return Math.round(
    (summary.componentSums[component] / (summary.scoredCount * COMPONENT_MAX[component])) * 100,
  );
}

/**
 * One CSV cell. Quotes when needed, and neutralises a leading = + - @ so a
 * subject or class name can never be executed as a formula when the export is
 * opened in a spreadsheet.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export type AnalyticsCsvRow = {
  sessionLabel: string;
  termLabel: string;
  className: string;
  subject: string;
  status: string;
  summary: GradebookSummary;
};

export function buildAnalyticsCsv(rows: AnalyticsCsvRow[]): string {
  const header = [
    "Session",
    "Term",
    "Class",
    "Subject",
    "Gradebook status",
    "Students",
    "Students scored",
    "Average (%)",
    "Pass rate (%)",
    ...(Object.keys(COMPONENT_MAX) as ScoreComponent[]).map(
      (key) => `${COMPONENT_LABELS[key]} avg (% of ${COMPONENT_MAX[key]})`,
    ),
    ...GRADE_BANDS,
    "Top student",
    "Top score",
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.sessionLabel,
        row.termLabel,
        row.className,
        row.subject,
        row.status,
        row.summary.studentCount,
        row.summary.scoredCount,
        row.summary.average,
        row.summary.passRate,
        ...(Object.keys(COMPONENT_MAX) as ScoreComponent[]).map((key) =>
          componentPercent(row.summary, key),
        ),
        ...GRADE_BANDS.map((band) => row.summary.grades[band]),
        row.summary.topStudent?.name ?? "",
        row.summary.topStudent?.total ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  // CRLF + BOM: what Excel expects, and it keeps non-ASCII names intact.
  return `﻿${lines.join("\r\n")}\r\n`;
}
