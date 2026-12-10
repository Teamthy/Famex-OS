"use client";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import AdminSidebar from "@/components/AdminSidebar";
import PortalTopbar from "@/components/PortalTopbar";
import { Search, UserPlus, X } from "lucide-react";
import { useToast } from "@/components/Toast";
type Class = { id: string; displayName: string; capacity: number | null; level: string };
type OfferedSubject = {
  id: string;
  name: string;
  code: string | null;
  level: string;
  category: "COMPULSORY" | "ELECTIVE";
};
type Student = {
  id: string;
  studentId: string;
  displayName: string;
  guardianName: string | null;
  guardianPhone: string | null;
  guardianEmail: string | null;
  className: string;
  classId: string;
  outstanding: number;
  feeStatus: "PAID" | "OWING" | "NOT_BILLED";
};
export default function StudentsPage() {
  const { toast } = useToast();
  const enrollmentIntent = useRef<{ body: string; key: string } | null>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [students, setStudents] = useState<Student[]>([]),
    [classes, setClasses] = useState<Class[]>([]),
    [subjects, setSubjects] = useState<OfferedSubject[]>([]),
    [selectedClassId, setSelectedClassId] = useState(""),
    [selectedSubjectIds, setSelectedSubjectIds] = useState<string[]>([]),
    [open, setOpen] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [search, setSearch] = useState(""),
    [classFilter, setClassFilter] = useState("ALL"),
    [feeFilter, setFeeFilter] = useState("ALL");
  const load = useCallback(async () => {
    const r = await fetch("/api/admin/students", { cache: "no-store" });
    const j = await r.json();
    if (r.ok) {
      setStudents(j.students);
      setClasses(j.classes);
      setSubjects(j.subjects ?? []);
    } else setError(j.error || "Could not load students.");
  }, []);
  useEffect(() => {
    let cancelled = false;
    async function loadInitial() {
      try {
        const response = await fetch("/api/admin/students", { cache: "no-store" });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "Could not load students.");
        if (!cancelled) {
          setStudents(body.students);
          setClasses(body.classes);
          setSubjects(body.subjects ?? []);
        }
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Could not load students.");
        }
      }
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    setNotice("");
    const form = new FormData(e.currentTarget);
    const body = JSON.stringify({
      ...Object.fromEntries(form),
      subjectIds: selectedSubjectIds,
    });
    if (!enrollmentIntent.current || enrollmentIntent.current.body !== body) {
      enrollmentIntent.current = { body, key: crypto.randomUUID() + crypto.randomUUID() };
    }
    try {
      const r = await fetch("/api/admin/students", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": enrollmentIntent.current.key,
        },
        body,
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Enrollment failed.");
      enrollmentIntent.current = null;
      setOpen(false);
      const assigned: number = j.subjects?.assigned ?? 0;
      const warnings: string[] = j.subjects?.warnings ?? [];
      // Say the subject count out loud. "Enrolled" with zero subjects is a
      // student who cannot sit an exam, and the school needs to know at the
      // moment of enrolment, not when the first CBT paper fails to appear.
      const subjectLine =
        assigned > 0
          ? `${assigned} subject${assigned === 1 ? "" : "s"} assigned.`
          : "No subjects were assigned.";
      const parentLine = !j.parentAccount
        ? "No parent login account was created because no guardian email was provided."
        : j.parentAccount.temporaryPassword
          ? `Temporary parent password (show once): ${j.parentAccount.temporaryPassword}`
          : j.parentAccount.mustChangePassword
            ? "The parent account was created, but its one-time password is not available in this retry; use the reviewed account-recovery process if it was not saved."
            : "Parent account is already linked; no new password was created.";
      const studentLoginLine = j.studentAccount?.temporaryPassword
        ? `Student login ${j.studentAccount.email}; temporary password (copy now): ${j.studentAccount.temporaryPassword}. The account is active and requires a password change at first sign-in.`
        : `Student login ${j.studentAccount?.email ?? "created"} is active. Its one-time password is unavailable on this retry; use the student profile's reset process.`;
      setNotice(
        `${j.student.displayName} enrolled in ${j.student.className}. ${subjectLine} ${studentLoginLine} ${parentLine}${warnings.length ? ` — ${warnings.join(" ")}` : ""}`,
      );
      const enrollmentWarning = warnings.length > 0 || assigned === 0;
      toast(
        enrollmentWarning
          ? `${j.student.displayName} was enrolled with subject-assignment warnings.`
          : `${j.student.displayName} enrolled with an active student account and a parent account.`,
        enrollmentWarning ? "warning" : "success",
      );
      try {
        await load();
      } catch {
        toast("Student enrolled, but the student list could not refresh.", "warning");
      }
    } catch (submitError) {
      const message = submitError instanceof Error ? submitError.message : "Enrollment failed.";
      setError(message);
      toast(message, "error");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }
  /**
   * Text search alone was the only filter, over every student in the school.
   * An admin chasing unpaid fees in SS2 had to know a name before they could
   * narrow anything — the list is not useful at 600 rows.
   */
  const shown = students.filter((x) => {
    const matchesText = `${x.displayName} ${x.studentId} ${x.className}`
      .toLowerCase()
      .includes(search.toLowerCase());
    const matchesClass = classFilter === "ALL" || x.classId === classFilter;
    const matchesFee = feeFilter === "ALL" || x.feeStatus === feeFilter;
    return matchesText && matchesClass && matchesFee;
  });
  return (
    <>
      <PortalTopbar title="Student records" />
      <main className="mx-auto flex max-w-[1600px] gap-8 px-4 py-6 sm:px-6">
        <AdminSidebar />
        <section className="min-w-0 flex-1">
          <div className="rounded-[2rem] bg-brand-navy p-7 text-white">
            <p className="text-xs font-bold uppercase tracking-widest text-brand-green">
              People & placement
            </p>
            <h1 className="mt-2 font-display text-4xl tracking-widest">
              STUDENT <span className="text-brand-green">RECORDS</span>
            </h1>
            <p className="mt-3 max-w-2xl text-sm text-white/85">
              Create active student and parent accounts, choose offered subjects, and place each
              learner into an active class.
            </p>
          </div>
          {notice && (
            <div className="mt-5 flex items-start justify-between gap-3 rounded-2xl border border-brand-green/30 bg-famex-lime/10 p-4 text-sm text-[var(--text-primary)]">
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
            <div className="mt-5 rounded-2xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-600">
              {error}
            </div>
          )}
          <div className="mt-6 flex flex-wrap justify-between gap-3">
            <label className="relative">
              <Search className="absolute left-3 top-3 text-[var(--text-muted)]" size={16} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="rounded-full border border-[var(--input-border)] bg-[var(--input-bg)] py-2.5 pl-9 pr-4 text-sm"
                placeholder="Search students"
              />
            </label>

            {/* Class and payment filters. Text search over every student in
                the school was the only way to narrow the list, which is
                useless for "show me everyone in SS2 who still owes". */}
            <select
              aria-label="Filter by class"
              value={classFilter}
              onChange={(e) => setClassFilter(e.target.value)}
              className="rounded-full border border-[var(--input-border)] bg-[var(--input-bg)] px-4 py-2.5 text-sm"
            >
              <option value="ALL">All classes</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by fee status"
              value={feeFilter}
              onChange={(e) => setFeeFilter(e.target.value)}
              className="rounded-full border border-[var(--input-border)] bg-[var(--input-bg)] px-4 py-2.5 text-sm"
            >
              <option value="ALL">Any fee status</option>
              <option value="OWING">Owing</option>
              <option value="PAID">Paid</option>
              <option value="NOT_BILLED">Not billed</option>
            </select>

            <span className="self-center text-xs text-[var(--text-muted)]">
              {shown.length} of {students.length}
            </span>

            <button
              onClick={() => {
                setSelectedClassId("");
                setSelectedSubjectIds([]);
                setOpen(true);
              }}
              className="inline-flex items-center gap-2 rounded-full bg-famex-lime px-5 py-2.5 text-xs font-bold uppercase tracking-widest text-brand-navy"
            >
              <UserPlus size={15} /> Enrol student
            </button>
          </div>
          <div className="mt-5 overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--surface-card)]">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-[var(--surface-disabled)] text-[11px] uppercase tracking-widest text-[var(--text-muted)]">
                  <tr>
                    <th className="p-4">Student</th>
                    <th className="p-4">Class</th>
                    <th className="p-4">Parent / Guardian</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((s) => (
                    <tr className="border-t border-[var(--border-subtle)]" key={s.id}>
                      <td className="p-4">
                        {/* The rows were static text. There was no way to open a
                          single child from here at all. */}
                        <Link
                          href={`/admin/students/${s.id}`}
                          className="font-bold text-[var(--text-primary)] hover:text-brand-green hover:underline"
                        >
                          {s.displayName}
                        </Link>
                        <small className="mt-1 block font-mono text-[var(--text-muted)]">
                          {s.studentId}
                        </small>
                        <span
                          className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-widest ${
                            s.feeStatus === "PAID"
                              ? "bg-famex-lime/15 text-brand-green"
                              : s.feeStatus === "OWING"
                                ? "bg-red-500/15 text-red-500"
                                : "bg-brand-orange/15 text-brand-orange"
                          }`}
                        >
                          {s.feeStatus === "PAID"
                            ? "Paid"
                            : s.feeStatus === "OWING"
                              ? `Owing ₦${Number(s.outstanding || 0).toLocaleString()}`
                              : "Not billed"}
                        </span>
                      </td>
                      <td className="p-4">{s.className}</td>
                      <td className="p-4">
                        {s.guardianName || "—"}
                        <small className="mt-1 block text-[var(--text-muted)]">
                          {s.guardianPhone || s.guardianEmail || "—"}
                        </small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!shown.length && (
              <p className="p-10 text-center text-sm text-[var(--text-muted)]">
                No student records found.
              </p>
            )}
          </div>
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
                  Secure enrollment
                </p>
                <h2 className="font-display text-3xl tracking-widest">NEW STUDENT</h2>
              </div>
              <button type="button" onClick={() => setOpen(false)} disabled={submitting}>
                <X />
              </button>
            </div>
            <fieldset disabled={submitting} className="mt-6 grid gap-4 sm:grid-cols-2">
              {[
                ["firstName", "First name", true],
                ["otherNames", "Other names", false],
                ["lastName", "Last name", true],
                ["guardianName", "Parent / guardian name", true],
                ["guardianPhone", "Guardian phone", true],
                ["guardianEmail", "Guardian email (parent login)", true],
              ].map(([n, l, required]) => (
                <label key={String(n)} className="text-xs font-bold uppercase tracking-wider">
                  {l}
                  <input
                    name={String(n)}
                    required={Boolean(required)}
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
                Class / arm
                <select
                  name="classId"
                  required
                  value={selectedClassId}
                  onChange={(event) => {
                    const nextClassId = event.target.value;
                    setSelectedClassId(nextClassId);
                    setSelectedSubjectIds([]);
                  }}
                  className="mt-2 w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] p-3 text-sm text-[var(--input-text)] normal-case outline-none transition focus:border-brand-green focus:ring-2 focus:ring-brand-green/20"
                >
                  <option value="">Select a class</option>
                  {classes.map((c) => (
                    <option value={c.id} key={c.id}>
                      {c.displayName}
                      {c.capacity ? ` · capacity ${c.capacity}` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
            {selectedClassId && (
              <fieldset
                disabled={submitting}
                className="mt-5 rounded-2xl border border-[var(--border-subtle)] p-4"
              >
                <legend className="px-2 text-xs font-bold uppercase tracking-wider">
                  Subjects offered to this class
                </legend>
                <p className="mb-3 text-xs text-[var(--text-muted)]">
                  Compulsory subjects are selected automatically. Choose the electives this student
                  will take.
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {subjects
                    .filter(
                      (subject) =>
                        subject.level ===
                        classes.find((item) => item.id === selectedClassId)?.level,
                    )
                    .map((subject) => {
                      const compulsory = subject.category === "COMPULSORY";
                      const checked = compulsory || selectedSubjectIds.includes(subject.id);
                      return (
                        <label
                          key={subject.id}
                          className="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3 text-sm transition-colors hover:border-brand-green/50 hover:bg-famex-lime/5"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={compulsory}
                            className="size-4 shrink-0 accent-brand-green focus:ring-2 focus:ring-brand-green/40"
                            onChange={(event) =>
                              setSelectedSubjectIds((current) =>
                                event.target.checked
                                  ? [...current, subject.id]
                                  : current.filter((id) => id !== subject.id),
                              )
                            }
                          />
                          <span>
                            {subject.name}
                            {subject.code ? ` (${subject.code})` : ""}
                          </span>
                          <span className="ml-auto text-[11px] text-[var(--text-muted)]">
                            {compulsory ? "Compulsory" : "Elective"}
                          </span>
                        </label>
                      );
                    })}
                  {!subjects.some(
                    (subject) =>
                      subject.level === classes.find((item) => item.id === selectedClassId)?.level,
                  ) && (
                    <p className="text-sm text-brand-orange">
                      No active subjects are configured for this class level.
                    </p>
                  )}
                </div>
              </fieldset>
            )}
            <p className="mt-5 text-xs text-[var(--text-muted)]">
              New student and parent accounts activate immediately. New accounts receive a one-time
              password and must change it at first sign-in. Existing parent accounts are linked
              without changing their password.
            </p>
            <button
              disabled={submitting}
              className="mt-6 w-full rounded-full bg-famex-lime py-3 text-xs font-bold uppercase tracking-widest text-brand-navy disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? "Enrolling…" : "Create student record"}
            </button>
          </form>
        </div>
      )}
    </>
  );
}
