"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cacheGet, cacheSet } from "@/lib/offline/db";
import { BookOpen, LoaderCircle, Search, UserPlus, Users, X } from "lucide-react";
import TeacherSidebar from "@/components/TeacherSidebar";
import PortalTopbar from "@/components/PortalTopbar";
import { GRADE_LABELS, gradeStudentCompleteness } from "@/lib/student-completeness";
import { useToast } from "@/components/Toast";

type Assignment = {
  id: string;
  role: string;
  subjectName: string | null;
  classId: string;
  className: string;
  level: string;
  capacity: number | null;
  studentCount: number;
};

type Student = {
  id: string;
  studentId: string;
  displayName: string;
  gender: string | null;
  classId: string;
  className: string;
  guardianName: string | null;
  guardianPhone: string | null;
  canManage: boolean;
};

type TeachableSubject = {
  id: string;
  name: string;
  code: string | null;
  category: string;
  assignedToMe: boolean;
};

type TeachableClass = {
  classId: string;
  className: string;
  level: string;
  subjects: TeachableSubject[];
  unresolved: Array<{ typed: string; ambiguous: boolean }>;
};

type Suggestion = {
  applicationId: string;
  firstName: string;
  lastName: string;
  classApplying: string;
  preferredArm: string | null;
  entranceScore: number | null;
  parentEmail: string;
  parentPhone: string;
  recommendedClassId: string | null;
};

type TeacherStudentsPayload = {
  assignments: Assignment[];
  students: Student[];
  suggestions: Suggestion[];
  teacher: { displayName: string; isFormTeacher: boolean; isSubjectTeacher: boolean };
  teachableSubjects: TeachableClass[];
  student?: { displayName: string; studentId: string; className: string };
  studentAccount?: {
    email: string;
    isActive: boolean;
    temporaryPassword: string | null;
    mustChangePassword: boolean;
  };
  parentAccount?: {
    temporaryPassword: string | null;
    mustChangePassword: boolean;
  } | null;
  subjects?: { assigned: number; warnings: string[] };
  error?: string;
};

function idemp() {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Secure request keys are unavailable in this browser. Reload using HTTPS.");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default function TeacherStudentsPage() {
  const { toast } = useToast();
  const enrollmentIntent = useRef<{ body: string; key: string } | null>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [teacher, setTeacher] = useState({
    displayName: "",
    isFormTeacher: false,
    isSubjectTeacher: false,
  });
  const [search, setSearch] = useState("");
  const [classId, setClassId] = useState("All");
  const [scope, setScope] = useState<"all" | "form" | "subject">("all");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [, setIsStale] = useState(false);
  const [open, setOpen] = useState(false);
  const [teachable, setTeachable] = useState<TeachableClass[]>([]);
  /** Which class the enrol form is targeting — drives the subject checklist. */
  const [enrolClassId, setEnrolClassId] = useState("");

  const load = useCallback(async () => {
    const url = "/api/teacher/students";
    // Offline: show cached data instantly
    const cached = await cacheGet<TeacherStudentsPayload>(url);
    if (cached) {
      const j = cached.data;
      setAssignments(j.assignments || []);
      setStudents(j.students || []);
      setSuggestions(j.suggestions || []);
      setTeacher(j.teacher || { displayName: "", isFormTeacher: false, isSubjectTeacher: false });
      setTeachable(j.teachableSubjects || []);
      setIsStale(true);
      setLoading(false);
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    setLoading(!cached);
    setError("");
    try {
      const r = await fetch(url, { cache: "no-store" });
      const j = (await r.json()) as TeacherStudentsPayload;
      if (!r.ok) throw new Error(j.error || "Unable to load students.");
      setAssignments(j.assignments || []);
      setStudents(j.students || []);
      setSuggestions(j.suggestions || []);
      setTeacher(j.teacher || { displayName: "", isFormTeacher: false, isSubjectTeacher: false });
      setTeachable(j.teachableSubjects || []);
      setIsStale(false);
      await cacheSet(url, j);
    } catch (e) {
      if (!cached) setError(e instanceof Error ? e.message : "Unable to load students.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadInitial() {
      let hasCachedData = false;
      const url = "/api/teacher/students";
      try {
        const cached = await cacheGet<TeacherStudentsPayload>(url);
        hasCachedData = Boolean(cached);
        if (cancelled) return;
        if (cached) {
          const body = cached.data;
          setAssignments(body.assignments || []);
          setStudents(body.students || []);
          setSuggestions(body.suggestions || []);
          setTeacher(
            body.teacher || { displayName: "", isFormTeacher: false, isSubjectTeacher: false },
          );
          setTeachable(body.teachableSubjects || []);
          setIsStale(true);
          setLoading(false);
        }
        if (typeof navigator !== "undefined" && !navigator.onLine) return;
        const response = await fetch(url, { cache: "no-store" });
        const body = (await response.json()) as TeacherStudentsPayload;
        if (!response.ok) throw new Error(body.error || "Unable to load students.");
        if (cancelled) return;
        setAssignments(body.assignments || []);
        setStudents(body.students || []);
        setSuggestions(body.suggestions || []);
        setTeacher(
          body.teacher || { displayName: "", isFormTeacher: false, isSubjectTeacher: false },
        );
        setTeachable(body.teachableSubjects || []);
        setIsStale(false);
        await cacheSet(url, body);
      } catch (loadError) {
        if (!cancelled && !hasCachedData) {
          setError(loadError instanceof Error ? loadError.message : "Unable to load students.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, []);

  const formClasses = useMemo(
    () => assignments.filter((a) => a.role === "FORM_TEACHER"),
    [assignments],
  );

  /**
   * Completeness, graded in the browser from data this page already has.
   *
   * Deliberately NOT another API call: the teacher's roster is at most a few
   * hundred rows, the inputs are already in `students`, and the grading function
   * is pure — so the score cannot disagree with the school-wide page. Subjects
   * are the one thing this endpoint does not return, so they are not counted
   * here rather than guessed at.
   */
  const completeness = useMemo(() => {
    const map = new Map<string, ReturnType<typeof gradeStudentCompleteness>>();
    for (const s of students)
      map.set(
        s.id,
        gradeStudentCompleteness({
          guardianPhone: s.guardianPhone,
          guardianName: s.guardianName,
        }),
      );
    return map;
  }, [students]);

  const shown = useMemo(() => {
    return students.filter((s) => {
      const q = search.trim().toLowerCase();
      const matchQ =
        !q ||
        s.displayName.toLowerCase().includes(q) ||
        s.studentId.toLowerCase().includes(q) ||
        (s.guardianPhone || "").includes(q);
      const matchC = classId === "All" || s.classId === classId;
      const matchScope = scope === "all" || (scope === "form" ? s.canManage : !s.canManage);
      return matchQ && matchC && matchScope;
    });
  }, [students, search, classId, scope]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const fd = new FormData(e.currentTarget);
      const body: Record<string, unknown> = Object.fromEntries(fd.entries());
      // Checkboxes arrive as repeated "subjectId" entries. getAll, not get:
      // FormData.get would keep only the first ticked subject.
      body.subjectIds = fd.getAll("subjectId").filter((v): v is string => typeof v === "string");
      const serialized = JSON.stringify(body);
      if (!enrollmentIntent.current || enrollmentIntent.current.body !== serialized) {
        enrollmentIntent.current = { body: serialized, key: idemp() };
      }
      const response = await fetch("/api/teacher/students", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": enrollmentIntent.current.key,
        },
        body: serialized,
      });
      const result = (await response.json()) as TeacherStudentsPayload;
      if (!response.ok) throw new Error(result.error || "Unable to enrol student.");
      if (!result.student)
        throw new Error("Enrollment response was incomplete; retry the same details.");
      enrollmentIntent.current = null;
      setOpen(false);
      const subjectCount = result.subjects?.assigned ?? 0;
      const warnings = result.subjects?.warnings ?? [];
      const parentLine = !result.parentAccount
        ? " No parent login account was created because no guardian email was provided."
        : result.parentAccount.temporaryPassword
          ? ` Parent temp password (copy now): ${result.parentAccount.temporaryPassword}`
          : result.parentAccount.mustChangePassword
            ? " The parent account was created, but its one-time password is not available in this retry; use the reviewed account-recovery process if it was not saved."
            : " Parent account is already linked; no new password was created.";
      const studentLoginLine = result.studentAccount?.temporaryPassword
        ? ` Student login ${result.studentAccount.email}; temporary password (copy now): ${result.studentAccount.temporaryPassword}. The account is active and requires a password change at first sign-in.`
        : ` Student login ${result.studentAccount?.email ?? "created"} is active. Its one-time password is unavailable on this retry; ask an administrator to reset it.`;
      setNotice(
        `Enrolled ${result.student.displayName} (${result.student.studentId}) into ${result.student.className}. ` +
          `${subjectCount > 0 ? `${subjectCount} subject${subjectCount === 1 ? "" : "s"} assigned.` : "No subjects were assigned."}` +
          `${warnings.length ? ` ${warnings.join(" ")}` : ""}${studentLoginLine}${parentLine}`,
      );
      const enrollmentWarning = warnings.length > 0 || subjectCount === 0;
      toast(
        enrollmentWarning
          ? `${result.student.displayName} was enrolled with subject-assignment warnings.`
          : `${result.student.displayName} enrolled with an active student account and a parent account.`,
        enrollmentWarning ? "warning" : "success",
      );
      await load();
    } catch (submitError) {
      const message =
        submitError instanceof Error ? submitError.message : "Unable to enrol student.";
      setError(message);
      toast(message, "error");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <>
      <PortalTopbar title="My students" />
      <main className="mx-auto flex max-w-[1600px] gap-8 px-4 py-6 sm:px-6">
        <TeacherSidebar />
        <section className="min-w-0 flex-1 space-y-6">
          <div className="rounded-[2rem] bg-brand-navy p-7 text-white">
            <p className="text-xs font-bold uppercase tracking-widest text-brand-green">
              Live class roster
            </p>
            <h1 className="mt-2 font-display text-4xl tracking-widest">
              MY <span className="text-brand-green">STUDENTS</span>
            </h1>
            <p className="mt-3 max-w-2xl text-sm text-white/85">
              {teacher.isFormTeacher
                ? "Form teachers can enrol learners into their class and see entrance-pass suggestions."
                : "Subject teachers see every learner across assigned classes. Enrolment is limited to form teachers and admins."}
            </p>
          </div>

          {notice && (
            <div className="flex items-start justify-between gap-3 break-all rounded-2xl border border-brand-green/30 bg-famex-lime/10 p-4 text-sm">
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice("")}
                aria-label="Hide enrollment credentials"
              >
                <X size={16} />
              </button>
            </div>
          )}
          {error && (
            <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-600">
              {error}
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4">
              <Users className="mb-2 text-[var(--text-accent)]" size={18} />
              <div className="font-display text-2xl">{students.length}</div>
              <div className="text-[11px] uppercase tracking-widest text-[var(--text-muted)]">
                Visible students
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4">
              <BookOpen className="mb-2 text-[var(--text-accent-warm)]" size={18} />
              <div className="font-display text-2xl">{assignments.length}</div>
              <div className="text-[11px] uppercase tracking-widest text-[var(--text-muted)]">
                Assignments
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4">
              <UserPlus className="mb-2 text-blue-500" size={18} />
              <div className="font-display text-2xl">{suggestions.length}</div>
              <div className="text-[11px] uppercase tracking-widest text-[var(--text-muted)]">
                Entrance suggestions
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {(["all", "form", "subject"] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                onClick={() => setScope(sc)}
                className={`rounded-full px-4 py-2 text-[11px] font-bold uppercase tracking-widest ${
                  scope === sc
                    ? "bg-famex-lime text-white"
                    : "border border-[var(--input-border)] text-[var(--text-muted)]"
                }`}
              >
                {sc === "all"
                  ? "All students"
                  : sc === "form"
                    ? "My form class"
                    : "Subject students"}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex flex-1 flex-col gap-3 sm:flex-row">
              <label className="relative flex-1">
                <Search className="absolute left-3 top-3 text-[var(--text-muted)]" size={16} />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="w-full rounded-full border border-[var(--input-border)] bg-[var(--input-bg)] py-2.5 pl-9 pr-4 text-sm"
                  placeholder="Search name, ID, phone"
                />
              </label>
              <select
                aria-label="Filter by class"
                value={classId}
                onChange={(e) => setClassId(e.target.value)}
                className="rounded-full border border-[var(--input-border)] bg-[var(--input-bg)] px-4 py-2.5 text-sm"
              >
                <option value="All">All classes</option>
                {[...new Map(assignments.map((a) => [a.classId, a])).values()].map((a) => (
                  <option key={a.classId} value={a.classId}>
                    {a.className}
                  </option>
                ))}
              </select>
            </div>
            {teacher.isFormTeacher && (
              <button
                onClick={() => setOpen(true)}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-famex-lime px-5 py-2.5 text-xs font-bold uppercase tracking-widest text-brand-navy"
              >
                <UserPlus size={15} /> Enrol into my class
              </button>
            )}
          </div>

          {!!suggestions.length && teacher.isFormTeacher && (
            <div className="rounded-3xl border border-brand-orange/30 bg-brand-orange/5 p-5">
              <h2 className="font-display text-xl tracking-widest text-brand-orange">
                ENTRANCE PASS — SUGGESTED
              </h2>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Paid applicants who passed entrance for your form class level. Complete placement
                from Admissions or enrol manually with matching details.
              </p>
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                {suggestions.map((s) => (
                  <div
                    key={s.applicationId}
                    className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4 text-sm"
                  >
                    <b>
                      {s.firstName} {s.lastName}
                    </b>
                    <div className="mt-1 text-xs text-[var(--text-muted)]">
                      {s.applicationId} · {s.classApplying}
                      {s.preferredArm ? s.preferredArm : ""} · score {s.entranceScore ?? "—"}
                    </div>
                    <div className="mt-1 text-xs text-[var(--text-muted)]">
                      {s.parentEmail} · {s.parentPhone}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--surface-card)]">
            {loading ? (
              <div className="flex items-center justify-center gap-2 p-12 text-sm text-[var(--text-muted)]">
                <LoaderCircle className="animate-spin" size={18} /> Loading roster…
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--surface-disabled)] text-[11px] uppercase tracking-widest text-[var(--text-muted)]">
                    <tr>
                      <th className="p-4">Student</th>
                      <th className="p-4">Class</th>
                      <th className="p-4">Profile</th>
                      <th className="p-4">Guardian</th>
                      <th className="p-4">Access</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((s) => (
                      <tr key={s.id} className="border-t border-[var(--border-subtle)]">
                        <td className="p-4">
                          <b>{s.displayName}</b>
                          <span className="mt-1 block font-mono text-xs text-[var(--text-muted)]">
                            {s.studentId}
                          </span>
                        </td>
                        <td className="p-4">{s.className}</td>
                        <td className="p-4">
                          {(() => {
                            const grade = completeness.get(s.id);
                            if (!grade) return "—";
                            return (
                              <span
                                className={`rounded-full px-2 py-1 text-[11px] font-bold uppercase tracking-wider ${
                                  grade.criticalMissing > 0
                                    ? "bg-amber-500/15 text-amber-600"
                                    : "bg-famex-lime/15 text-brand-green"
                                }`}
                                title={
                                  grade.missing.length
                                    ? `Missing: ${grade.missing.map((m) => m.label).join(", ")}`
                                    : "Nothing missing"
                                }
                              >
                                {grade.score}% · {GRADE_LABELS[grade.grade]}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="p-4">
                          {s.guardianName || "—"}
                          <span className="mt-1 block text-xs text-[var(--text-muted)]">
                            {s.guardianPhone || "—"}
                          </span>
                        </td>
                        <td className="p-4">
                          <span
                            className={`rounded-full px-2 py-1 text-[11px] font-bold uppercase tracking-wider ${
                              s.canManage
                                ? "bg-famex-lime/15 text-brand-green"
                                : "bg-[var(--surface-disabled)] text-[var(--text-muted)]"
                            }`}
                          >
                            {s.canManage ? "Form class" : "Subject only"}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!loading && !shown.length && (
              <p className="p-10 text-center text-sm text-[var(--text-muted)]">
                No students match this filter.
              </p>
            )}
          </div>

          {!!formClasses.length && (
            <div className="grid gap-3 md:grid-cols-2">
              {formClasses.map((c) => (
                <div
                  key={c.id}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4 text-sm"
                >
                  <b>{c.className}</b>
                  <div className="mt-1 text-xs text-[var(--text-muted)]">
                    Form teacher · {c.studentCount}
                    {c.capacity != null ? ` / ${c.capacity}` : ""} learners
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>

      {open && (
        <div className="fixed inset-0 z-[100] grid place-items-center bg-black/60 p-4">
          <form
            onSubmit={submit}
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl bg-[var(--bg-primary)] p-7"
          >
            <div className="flex justify-between">
              <div>
                <p className="text-xs font-bold uppercase tracking-widest text-brand-green">
                  Form teacher enrolment
                </p>
                <h2 className="font-display text-3xl tracking-widest">NEW STUDENT</h2>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={submitting}
                aria-label="Close"
              >
                <X />
              </button>
            </div>
            <fieldset disabled={submitting} className="mt-6 grid gap-4 sm:grid-cols-2">
              {(
                [
                  ["firstName", "First name", true],
                  ["otherNames", "Other names", false],
                  ["lastName", "Last name", true],
                  ["guardianName", "Parent / guardian name", true],
                  ["guardianPhone", "Guardian phone", true],
                  ["guardianEmail", "Guardian email (parent login)", true],
                ] as const
              ).map(([n, l, required]) => (
                <label key={n} className="text-xs font-bold uppercase tracking-wider">
                  {l}
                  <input
                    name={n}
                    required={required}
                    type={n === "guardianEmail" ? "email" : "text"}
                    className="mt-2 w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] p-3 text-sm normal-case"
                  />
                </label>
              ))}
              <label className="text-xs font-bold uppercase tracking-wider">
                Gender
                <select
                  name="gender"
                  className="mt-2 w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] p-3 text-sm normal-case"
                >
                  <option value="">Prefer not to say</option>
                  <option>Female</option>
                  <option>Male</option>
                </select>
              </label>
              <label className="text-xs font-bold uppercase tracking-wider">
                My form class
                <select
                  name="classId"
                  required
                  value={enrolClassId}
                  onChange={(event) => setEnrolClassId(event.target.value)}
                  className="mt-2 w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] p-3 text-sm normal-case"
                >
                  <option value="">Select class</option>
                  {formClasses.map((c) => (
                    <option key={c.classId} value={c.classId}>
                      {c.className}
                      {c.capacity != null ? ` · ${c.studentCount}/${c.capacity}` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>

            {/* ── Subject checklist ────────────────────────────────────────
                Ticking nothing is what left earlier students with no exams,
                no roster entry and no report-card marks, so the list is shown
                as soon as a class is chosen and the teacher's own subjects
                arrive pre-ticked. */}
            {enrolClassId ? (
              <SubjectChecklist
                entry={teachable.find((t) => t.classId === enrolClassId)}
                disabled={submitting}
              />
            ) : null}
            <p className="mt-5 text-xs text-[var(--text-muted)]">
              New student and parent accounts are active immediately. Their one-time passwords are
              shown once and must be changed at first sign-in. Existing parent accounts are linked
              without changing their password.
            </p>
            <button
              disabled={submitting}
              className="mt-6 w-full rounded-full bg-famex-lime py-3 text-xs font-bold uppercase tracking-widest text-brand-navy disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? "Enrolling…" : "Create student in my class"}
            </button>
          </form>
        </div>
      )}
    </>
  );
}

/**
 * The subject checklist for the enrol form.
 *
 * Pre-ticks the subjects this teacher is assigned to teach in this class, but
 * the teacher is the authority on what the child actually takes — a form
 * teacher enrolling a new pupil may not teach them anything. Compulsory
 * subjects are added server-side regardless, so unticking one is not a way to
 * drop Mathematics.
 */
function SubjectChecklist({
  entry,
  disabled = false,
}: {
  entry?: TeachableClass;
  disabled?: boolean;
}) {
  if (!entry)
    return (
      <p className="mt-5 rounded-xl border border-[var(--border-subtle)] p-4 text-xs text-[var(--text-muted)]">
        Select a class to choose subjects.
      </p>
    );

  if (!entry.subjects.length)
    return (
      <p className="mt-5 rounded-xl border border-amber-400/60 bg-amber-400/10 p-4 text-xs">
        No subjects are set up for {entry.level} yet, so this student will have none until an
        administrator adds them under Subjects. The student will still be enrolled.
      </p>
    );

  return (
    <fieldset
      disabled={disabled}
      className="mt-5 rounded-2xl border border-[var(--border-subtle)] p-4"
    >
      <legend className="px-2 text-xs font-bold uppercase tracking-widest">
        Subjects for this student
      </legend>
      <p className="mb-3 text-xs text-[var(--text-muted)]">
        Your own subjects in {entry.className} are already ticked.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {entry.subjects.map((subject) => (
          <label
            key={subject.id}
            className="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] p-3 text-sm transition-colors hover:border-brand-green/50 hover:bg-famex-lime/5"
          >
            <input
              type="checkbox"
              name="subjectId"
              value={subject.id}
              defaultChecked={subject.assignedToMe}
              className="size-4 shrink-0 accent-[var(--brand-green,#7AB93F)] focus:ring-2 focus:ring-brand-green/40"
            />
            <span className="min-w-0">
              {subject.name}
              {subject.code ? (
                <span className="ml-1 text-[var(--text-muted)]">({subject.code})</span>
              ) : null}
              {subject.assignedToMe ? (
                <span className="ml-2 text-[11px] font-bold uppercase tracking-widest text-brand-green">
                  mine
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
      {entry.unresolved.length ? (
        <p className="mt-3 rounded-xl border border-amber-400/60 bg-amber-400/10 p-3 text-xs">
          {entry.unresolved.length} of your subject assignments could not be matched to the subject
          catalogue ({entry.unresolved.map((u) => u.typed).join(", ")}
          {entry.unresolved.some((u) => u.ambiguous) ? " — more than one subject matches" : ""}).
          Ask an administrator to correct them under Staff assignments; until then those subjects
          cannot be ticked here.
        </p>
      ) : null}
    </fieldset>
  );
}
