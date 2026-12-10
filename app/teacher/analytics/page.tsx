"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import PortalTopbar from "@/components/PortalTopbar";
import TeacherSidebar from "@/components/TeacherSidebar";
import { useApi } from "@/lib/useApi";
import { useToast } from "@/components/Toast";
import {
  COMPONENT_LABELS,
  COMPONENT_MAX,
  GRADE_BANDS,
  buildAnalyticsCsv,
  combineSummaries,
  componentPercent,
  type GradebookSummary,
  type ScoreComponent,
} from "@/lib/teacher-analytics";
import {
  Activity,
  AlertCircle,
  Award,
  BarChart3,
  Download,
  LoaderCircle,
  RefreshCw,
  Target,
  Users,
} from "lucide-react";

/**
 * Teacher analytics — every number on this page comes from
 * GET /api/teacher/analytics, which is scoped to the caller's own gradebooks,
 * CBT exams and attendance sessions.
 *
 * It used to render literals: "76%" average, "89%" pass rate, "24 tests", a
 * made-up class table with named students, "+4% vs last term" deltas and four
 * "AI-powered insights" — none of them computed from anything. The deltas and
 * the insights are gone rather than re-invented: there is no stored term-on-
 * term comparison and no model behind the insights, and a confident invented
 * sentence about a real class is worse than no sentence.
 */

type AnalyticsGradebook = {
  id: string;
  subject: string;
  className: string;
  sessionLabel: string;
  termLabel: string;
  status: string;
  summary: GradebookSummary;
};

type AnalyticsResponse = {
  term: { sessionLabel: string; termLabel: string; isEstimated: boolean };
  attendance: {
    overallRate: number | null;
    totalSessions: number;
    byClass: { className: string; rate: number | null; sessions: number }[];
  };
  exams: {
    title: string;
    className: string;
    attempts: number;
    avgScore: number | null;
    sessionLabel: string | null;
    status: string;
  }[];
  gradebooks: AnalyticsGradebook[];
};

const ALL = "__all__";
const termKey = (g: { sessionLabel: string; termLabel: string }) =>
  `${g.sessionLabel}|${g.termLabel}`;

function scoreTone(score: number | null) {
  if (score === null) return "bg-[var(--surface-disabled)] text-[var(--text-secondary)]";
  if (score >= 60) return "bg-[var(--status-success-bg)] text-[var(--status-success-text)]";
  if (score >= 40) return "bg-[var(--status-warning-bg)] text-[var(--status-warning-text)]";
  return "bg-[var(--status-error-bg)] text-[var(--status-error-text)]";
}

function barTone(score: number | null) {
  if (score === null) return "bg-[var(--border-strong)]";
  if (score >= 60) return "bg-famex-success";
  if (score >= 40) return "bg-famex-warning";
  return "bg-famex-danger";
}

const pct = (value: number | null) => (value === null ? "—" : `${value}%`);

const cardClass =
  "rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 shadow-[var(--card-shadow)]";
const thClass =
  "px-3 py-2 text-xs uppercase tracking-wider text-[var(--text-secondary)] font-bold whitespace-nowrap";

export default function TeacherAnalyticsPage() {
  const { toast } = useToast();
  const { data, loading, error, refetch } = useApi<AnalyticsResponse>("/api/teacher/analytics");
  const [termChoice, setTermChoice] = useState<string | null>(null);
  const [subject, setSubject] = useState(ALL);

  const gradebooks = useMemo(() => data?.gradebooks ?? [], [data]);

  const termOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const g of gradebooks) seen.set(termKey(g), `${g.termLabel} · ${g.sessionLabel}`);
    return [...seen].map(([value, label]) => ({ value, label }));
  }, [gradebooks]);

  // Default to the school's current term when the teacher has gradebooks in
  // it; otherwise show everything rather than an empty first screen.
  const currentKey = data ? termKey(data.term) : "";
  const selectedTerm =
    termChoice ?? (termOptions.some((option) => option.value === currentKey) ? currentKey : ALL);

  const subjectOptions = useMemo(
    () => [...new Set(gradebooks.map((g) => g.subject))].sort((a, b) => a.localeCompare(b)),
    [gradebooks],
  );

  const visible = useMemo(
    () =>
      gradebooks.filter(
        (g) =>
          (selectedTerm === ALL || termKey(g) === selectedTerm) &&
          (subject === ALL || g.subject === subject),
      ),
    [gradebooks, selectedTerm, subject],
  );

  const overall = useMemo(() => combineSummaries(visible.map((g) => g.summary)), [visible]);
  const exams = data?.exams ?? [];
  const examsWithAttempts = exams.filter((exam) => exam.attempts > 0);
  const attendance = data?.attendance;

  const exportCsv = () => {
    if (!visible.length) {
      toast("There is nothing to export for this filter yet.", "warning");
      return;
    }
    const csv = buildAnalyticsCsv(
      visible.map((g) => ({
        sessionLabel: g.sessionLabel,
        termLabel: g.termLabel,
        className: g.className,
        subject: g.subject,
        status: g.status,
        summary: g.summary,
      })),
    );
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `teaching-analytics-${stamp}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`Exported ${visible.length} class record(s) to CSV.`, "success");
  };

  const metrics = [
    {
      label: "Average score",
      value: pct(overall.average),
      note: overall.scoredCount
        ? `across ${overall.scoredCount} scored result(s)`
        : "no scores entered yet",
      icon: Target,
    },
    {
      label: "Pass rate",
      value: pct(overall.passRate),
      note: overall.scoredCount
        ? `${overall.passCount} of ${overall.scoredCount} at 40% or above`
        : "no scores entered yet",
      icon: Award,
    },
    {
      label: "Results scored",
      value: `${overall.scoredCount}/${overall.studentCount}`,
      note: `${visible.length} class gradebook(s)`,
      icon: Users,
    },
    {
      label: "CBT exams",
      value: String(exams.length),
      note: `${examsWithAttempts.length} with attempts · all terms`,
      icon: Activity,
    },
  ];

  return (
    <>
      <PortalTopbar />
      <main className="bg-[var(--bg-primary)] min-h-screen theme-transition">
        <section className="pt-24 pb-10 bg-brand-navy px-6">
          <div className="mx-auto max-w-7xl">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-famex-lime/20 border border-brand-green/40 text-brand-green text-xs font-bold uppercase tracking-widest mb-3">
              <BarChart3 size={11} aria-hidden="true" /> Teaching Analytics
            </span>
            <h1 className="font-display text-4xl md:text-5xl tracking-widest text-white mb-2">
              MY <span className="text-brand-green">ANALYTICS</span>
            </h1>
            <p className="text-white/85 text-sm">
              Scores, pass rates and attendance for the classes and gradebooks assigned to you.
            </p>
          </div>
        </section>

        <section className="py-10 px-6">
          <div className="mx-auto max-w-7xl flex flex-col lg:flex-row gap-8">
            <TeacherSidebar />

            <div className="flex-1 min-w-0 space-y-6">
              {loading && (
                <div
                  role="status"
                  className={`${cardClass} flex items-center gap-3 text-sm text-[var(--text-secondary)]`}
                >
                  <LoaderCircle className="animate-spin" size={18} aria-hidden="true" />
                  Loading your analytics…
                </div>
              )}

              {!loading && error && (
                <div
                  role="alert"
                  className="rounded-2xl border border-[var(--status-error-border)] bg-[var(--status-error-bg)] p-6"
                >
                  <div className="flex items-start gap-3 text-[var(--status-error-text)]">
                    <AlertCircle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Analytics could not be loaded.</p>
                      <p className="mt-1 text-sm">{error}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refetch()}
                    className="mt-4 inline-flex items-center gap-2 rounded-full bg-brand-navy px-5 py-2.5 text-sm font-bold text-white"
                  >
                    <RefreshCw size={14} aria-hidden="true" /> Try again
                  </button>
                </div>
              )}

              {!loading && !error && data && (
                <>
                  {/* Filter bar */}
                  <div className="flex flex-wrap items-end gap-3">
                    <div>
                      <label
                        htmlFor="analytics-term"
                        className="mb-1 block text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]"
                      >
                        Term
                      </label>
                      <select
                        id="analytics-term"
                        value={selectedTerm}
                        onChange={(e) => setTermChoice(e.target.value)}
                        className="px-5 py-2.5 rounded-full bg-[var(--input-bg)] border border-[var(--input-border)] text-[var(--input-text)] text-sm"
                      >
                        <option value={ALL}>All terms</option>
                        {termOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label
                        htmlFor="analytics-subject"
                        className="mb-1 block text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]"
                      >
                        Subject
                      </label>
                      <select
                        id="analytics-subject"
                        value={subject}
                        onChange={(e) => setSubject(e.target.value)}
                        className="px-5 py-2.5 rounded-full bg-[var(--input-bg)] border border-[var(--input-border)] text-[var(--input-text)] text-sm"
                      >
                        <option value={ALL}>All subjects</option>
                        {subjectOptions.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <button
                      type="button"
                      onClick={exportCsv}
                      disabled={!visible.length}
                      className="ml-auto inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-famex-lime text-brand-navy text-sm font-bold hover:bg-famex-lime-soft transition-all disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Download size={14} aria-hidden="true" /> Export CSV
                    </button>
                  </div>

                  <p className="text-xs text-[var(--text-secondary)]">
                    Current term: {data.term.termLabel} · {data.term.sessionLabel}
                    {data.term.isEstimated
                      ? " (estimated from the calendar — the school has not set a current term)"
                      : ""}
                    . Students with no scores entered yet are left out of averages.
                  </p>

                  {!gradebooks.length ? (
                    <div className={`${cardClass} text-center`}>
                      <BarChart3
                        className="mx-auto text-[var(--text-secondary)]"
                        size={28}
                        aria-hidden="true"
                      />
                      <h2 className="mt-3 font-display text-xl text-[var(--text-primary)]">
                        No gradebooks yet
                      </h2>
                      <p className="mx-auto mt-2 max-w-md text-sm text-[var(--text-secondary)]">
                        Analytics are built from the scores you enter. Open a gradebook for one of
                        your classes and this page fills in automatically.
                      </p>
                      <Link
                        href="/teacher/gradebook"
                        className="mt-4 inline-flex items-center gap-2 rounded-full bg-brand-navy px-5 py-2.5 text-sm font-bold text-white"
                      >
                        Open gradebook
                      </Link>
                    </div>
                  ) : (
                    <>
                      {/* Key metrics */}
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                        {metrics.map((metric) => (
                          <div
                            key={metric.label}
                            className="p-5 rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)] shadow-[var(--card-shadow)]"
                          >
                            <div className="w-10 h-10 rounded-xl bg-famex-lime/10 flex items-center justify-center mb-3 text-brand-green">
                              <metric.icon size={18} aria-hidden="true" />
                            </div>
                            <div className="font-display text-3xl text-[var(--text-primary)]">
                              {metric.value}
                            </div>
                            <div className="text-xs uppercase tracking-wider text-[var(--text-secondary)] mb-1">
                              {metric.label}
                            </div>
                            <div className="text-xs text-[var(--text-secondary)]">
                              {metric.note}
                            </div>
                          </div>
                        ))}
                      </div>

                      {!visible.length && (
                        <div className={`${cardClass} text-sm text-[var(--text-secondary)]`}>
                          No gradebooks match this term and subject. Change the filters above to see
                          your other classes.
                        </div>
                      )}

                      {visible.length > 0 && (
                        <>
                          {/* Component averages */}
                          <div className={cardClass}>
                            <h2 className="font-display text-lg text-[var(--text-primary)]">
                              Average by assessment
                            </h2>
                            <p className="text-xs text-[var(--text-secondary)] mb-6">
                              Mean score for each assessment as a percentage of its maximum mark.
                            </p>
                            {overall.scoredCount ? (
                              <div className="space-y-3">
                                {(Object.keys(COMPONENT_MAX) as ScoreComponent[]).map((key) => {
                                  const value = componentPercent(overall, key);
                                  return (
                                    <div key={key}>
                                      <div className="flex items-center justify-between mb-1.5 text-xs">
                                        <span className="font-bold text-[var(--text-primary)]">
                                          {COMPONENT_LABELS[key]}{" "}
                                          <span className="font-normal text-[var(--text-secondary)]">
                                            / {COMPONENT_MAX[key]}
                                          </span>
                                        </span>
                                        <span className="font-bold text-[var(--text-primary)]">
                                          {pct(value)}
                                        </span>
                                      </div>
                                      <div
                                        className="w-full h-3 rounded-full bg-[var(--surface-disabled)] overflow-hidden"
                                        role="img"
                                        aria-label={`${COMPONENT_LABELS[key]} average ${pct(value)}`}
                                      >
                                        <div
                                          className={`h-full ${barTone(value)}`}
                                          style={{ width: `${value ?? 0}%` }}
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <p className="text-sm text-[var(--text-secondary)]">
                                No scores have been entered for these gradebooks yet.
                              </p>
                            )}
                          </div>

                          {/* Grade distribution */}
                          <div className={cardClass}>
                            <h2 className="font-display text-lg text-[var(--text-primary)]">
                              Grade distribution
                            </h2>
                            <p className="text-xs text-[var(--text-secondary)] mb-6">
                              Number of scored results in each WAEC grade band.
                            </p>
                            {overall.scoredCount ? (
                              <div className="space-y-2">
                                {GRADE_BANDS.map((band) => {
                                  const count = overall.grades[band];
                                  const share = Math.round((count / overall.scoredCount) * 100);
                                  return (
                                    <div key={band} className="flex items-center gap-3 text-xs">
                                      <span className="w-7 font-bold text-[var(--text-primary)]">
                                        {band}
                                      </span>
                                      <div className="flex-1 h-4 rounded bg-[var(--surface-disabled)] overflow-hidden">
                                        <div
                                          className={`h-full ${band === "F9" ? "bg-famex-danger" : "bg-famex-primary"}`}
                                          style={{ width: `${share}%` }}
                                        />
                                      </div>
                                      <span className="w-24 text-right text-[var(--text-secondary)]">
                                        {count} · {share}%
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <p className="text-sm text-[var(--text-secondary)]">
                                No scores have been entered for these gradebooks yet.
                              </p>
                            )}
                          </div>

                          {/* Class performance */}
                          <div className={cardClass}>
                            <h2 className="font-display text-lg text-[var(--text-primary)]">
                              Class performance
                            </h2>
                            <p className="text-xs text-[var(--text-secondary)] mb-4">
                              One row per gradebook you own.
                            </p>
                            <div className="overflow-x-auto">
                              <table className="w-full min-w-[640px] text-sm">
                                <thead>
                                  <tr className="border-b border-[var(--border-subtle)] text-left">
                                    <th scope="col" className={thClass}>
                                      Class
                                    </th>
                                    <th scope="col" className={thClass}>
                                      Subject
                                    </th>
                                    <th scope="col" className={thClass}>
                                      Term
                                    </th>
                                    <th scope="col" className={`${thClass} text-center`}>
                                      Scored
                                    </th>
                                    <th scope="col" className={`${thClass} text-center`}>
                                      Average
                                    </th>
                                    <th scope="col" className={`${thClass} text-center`}>
                                      Pass rate
                                    </th>
                                    <th scope="col" className={thClass}>
                                      Top student
                                    </th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {visible.map((g) => (
                                    <tr
                                      key={g.id}
                                      className="border-b border-[var(--border-subtle)]"
                                    >
                                      <td className="px-3 py-3 font-bold text-[var(--text-primary)] whitespace-nowrap">
                                        {g.className}
                                      </td>
                                      <td className="px-3 py-3 text-[var(--text-secondary)]">
                                        {g.subject}
                                      </td>
                                      <td className="px-3 py-3 text-xs text-[var(--text-secondary)] whitespace-nowrap">
                                        {g.termLabel} · {g.sessionLabel}
                                      </td>
                                      <td className="px-3 py-3 text-center text-[var(--text-secondary)]">
                                        {g.summary.scoredCount}/{g.summary.studentCount}
                                      </td>
                                      <td className="px-3 py-3 text-center">
                                        <span
                                          className={`inline-block px-2 py-0.5 rounded-full text-xs font-bold ${scoreTone(g.summary.average)}`}
                                        >
                                          {pct(g.summary.average)}
                                        </span>
                                      </td>
                                      <td className="px-3 py-3 text-center text-[var(--text-primary)]">
                                        {pct(g.summary.passRate)}
                                      </td>
                                      <td className="px-3 py-3 text-xs text-[var(--text-secondary)]">
                                        {g.summary.topStudent
                                          ? `${g.summary.topStudent.name} (${g.summary.topStudent.total})`
                                          : "—"}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        </>
                      )}
                    </>
                  )}

                  {/* CBT exams */}
                  <div className={cardClass}>
                    <h2 className="font-display text-lg text-[var(--text-primary)]">CBT exams</h2>
                    <p className="text-xs text-[var(--text-secondary)] mb-4">
                      Exams you created, across all terms. Averages are a percentage of total marks.
                    </p>
                    {exams.length ? (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[480px] text-sm">
                          <thead>
                            <tr className="border-b border-[var(--border-subtle)] text-left">
                              <th scope="col" className={thClass}>
                                Exam
                              </th>
                              <th scope="col" className={thClass}>
                                Class
                              </th>
                              <th scope="col" className={`${thClass} text-center`}>
                                Attempts
                              </th>
                              <th scope="col" className={`${thClass} text-center`}>
                                Average
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {exams.map((exam, index) => (
                              <tr
                                key={`${exam.title}-${exam.className}-${index}`}
                                className="border-b border-[var(--border-subtle)]"
                              >
                                <td className="px-3 py-3 font-bold text-[var(--text-primary)]">
                                  {exam.title}
                                </td>
                                <td className="px-3 py-3 text-[var(--text-secondary)] whitespace-nowrap">
                                  {exam.className}
                                </td>
                                <td className="px-3 py-3 text-center text-[var(--text-secondary)]">
                                  {exam.attempts}
                                </td>
                                <td className="px-3 py-3 text-center">
                                  <span
                                    className={`inline-block px-2 py-0.5 rounded-full text-xs font-bold ${scoreTone(exam.avgScore)}`}
                                  >
                                    {pct(exam.avgScore)}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-sm text-[var(--text-secondary)]">
                        You have not created any CBT exams yet.
                      </p>
                    )}
                  </div>

                  {/* Attendance */}
                  <div className={cardClass}>
                    <h2 className="font-display text-lg text-[var(--text-primary)]">
                      Attendance — last 30 days
                    </h2>
                    <p className="text-xs text-[var(--text-secondary)] mb-4">
                      Share of students marked present in the registers you took.
                    </p>
                    {attendance && attendance.totalSessions > 0 ? (
                      <div className="space-y-3">
                        <p className="text-sm text-[var(--text-primary)]">
                          <strong>{pct(attendance.overallRate)}</strong> present across{" "}
                          {attendance.totalSessions} register(s).
                        </p>
                        {attendance.byClass.map((row) => (
                          <div key={row.className} className="flex items-center gap-3 text-xs">
                            <span className="w-24 shrink-0 font-bold text-[var(--text-primary)]">
                              {row.className}
                            </span>
                            <div className="flex-1 h-3 rounded-full bg-[var(--surface-disabled)] overflow-hidden">
                              <div
                                className="h-full bg-famex-primary"
                                style={{ width: `${row.rate ?? 0}%` }}
                              />
                            </div>
                            <span className="w-12 text-right text-[var(--text-secondary)]">
                              {pct(row.rate)}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm text-[var(--text-secondary)]">
                        No attendance registers were taken in the last 30 days.
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      </main>
    </>
  );
}
