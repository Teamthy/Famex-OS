"use client";

import PortalTopbar from "@/components/PortalTopbar";
import TeacherSidebar from "@/components/TeacherSidebar";
import { useApi } from "@/lib/useApi";
import { useToast } from "@/components/Toast";
import { csvCell } from "@/lib/teacher-analytics";
import {
  AlertCircle,
  Calendar,
  ClipboardCheck,
  Clock,
  Download,
  FileText,
  LoaderCircle,
  Lock,
  RefreshCw,
  TrendingUp,
  Users,
} from "lucide-react";

/**
 * My Records — the signed-in teacher's own attendance registers and audited
 * actions, read from GET /api/teacher/my-records.
 *
 * This page used to render a hard-coded RECORDS array ("Marked attendance for
 * JSS1A — Jul 21, 2025", "30 parents") to every teacher while the API that
 * returns their real history sat unused.
 */

type AttendanceRecord = {
  date: string;
  className: string;
  present: number;
  absent: number;
  late: number;
  total: number;
  locked: boolean;
};

type ActionRecord = { action: string; entityType: string | null; at: string };

type RecordsResponse = {
  teacher: { displayName: string; email: string };
  attendanceHistory: AttendanceRecord[];
  recentActions: ActionRecord[];
};

const dateFormat = new Intl.DateTimeFormat("en-NG", { dateStyle: "medium" });
const timeFormat = new Intl.DateTimeFormat("en-NG", { timeStyle: "short" });

function formatDate(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : dateFormat.format(date);
}

function formatTime(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : timeFormat.format(date);
}

/** "TEACHER_ANNOUNCEMENT_SENT" -> "Teacher announcement sent". */
function humanise(code: string) {
  const text = code.replaceAll("_", " ").replaceAll(".", " ").trim().toLowerCase();
  return text ? text[0].toUpperCase() + text.slice(1) : "Action";
}

/** "SchoolClass" -> "School class". */
function humaniseEntity(entity: string | null) {
  if (!entity) return "";
  return humanise(entity.replace(/([a-z])([A-Z])/g, "$1 $2"));
}

const cardClass =
  "rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)] shadow-[var(--card-shadow)]";

export default function MyRecordsPage() {
  const { toast } = useToast();
  const { data, loading, error, refetch } = useApi<RecordsResponse>("/api/teacher/my-records");

  const attendance = data?.attendanceHistory ?? [];
  const actions = data?.recentActions ?? [];
  const hasRecords = attendance.length > 0 || actions.length > 0;

  const exportCsv = () => {
    if (!hasRecords) {
      toast("There are no records to export yet.", "warning");
      return;
    }
    const lines = [
      ["Type", "Date", "Time", "Detail", "Present", "Absent", "Late", "Total", "Status"],
    ];
    for (const row of attendance) {
      lines.push([
        "Attendance register",
        formatDate(row.date),
        "",
        row.className,
        String(row.present),
        String(row.absent),
        String(row.late),
        String(row.total),
        row.locked ? "Locked" : "Open",
      ]);
    }
    for (const row of actions) {
      lines.push([
        "Action",
        formatDate(row.at),
        formatTime(row.at),
        `${humanise(row.action)}${row.entityType ? ` (${humaniseEntity(row.entityType)})` : ""}`,
        "",
        "",
        "",
        "",
        "",
      ]);
    }
    const csv = `﻿${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `my-records-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`Exported ${lines.length - 1} record(s) to CSV.`, "success");
  };

  const stats = [
    { label: "Registers taken", value: attendance.length, icon: ClipboardCheck },
    {
      label: "Registers locked",
      value: attendance.filter((row) => row.locked).length,
      icon: Lock,
    },
    {
      label: "Students marked",
      value: attendance.reduce((sum, row) => sum + row.total, 0),
      icon: Users,
    },
    { label: "Logged actions", value: actions.length, icon: TrendingUp },
  ];

  return (
    <>
      <PortalTopbar />
      <main className="bg-[var(--bg-primary)] min-h-screen theme-transition">
        <section className="pt-24 pb-10 bg-brand-navy px-6">
          <div className="mx-auto max-w-7xl">
            <h1 className="font-display text-4xl md:text-5xl tracking-widest text-white mb-2">
              MY <span className="text-brand-green">RECORDS</span>
            </h1>
            <p className="text-white/85 text-sm">
              Your most recent attendance registers and logged actions.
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
                  className={`${cardClass} flex items-center gap-3 p-6 text-sm text-[var(--text-secondary)]`}
                >
                  <LoaderCircle className="animate-spin" size={18} aria-hidden="true" />
                  Loading your records…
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
                      <p className="font-bold">Your records could not be loaded.</p>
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
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    {stats.map((stat) => (
                      <div key={stat.label} className={`${cardClass} p-4`}>
                        <stat.icon className="text-brand-green mb-2" size={18} aria-hidden="true" />
                        <div className="font-display text-2xl text-[var(--text-primary)]">
                          {stat.value}
                        </div>
                        <div className="text-xs uppercase tracking-wider text-[var(--text-secondary)]">
                          {stat.label}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-xs text-[var(--text-secondary)]">
                      Showing your 20 most recent registers and 20 most recent actions.
                    </p>
                    <button
                      type="button"
                      onClick={exportCsv}
                      disabled={!hasRecords}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-famex-lime text-brand-navy text-sm font-bold hover:bg-famex-lime-soft transition-all disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Download size={14} aria-hidden="true" /> Export CSV
                    </button>
                  </div>

                  {!hasRecords && (
                    <div className={`${cardClass} p-8 text-center`}>
                      <FileText
                        className="mx-auto text-[var(--text-secondary)]"
                        size={28}
                        aria-hidden="true"
                      />
                      <h2 className="mt-3 font-display text-xl text-[var(--text-primary)]">
                        Nothing recorded yet
                      </h2>
                      <p className="mx-auto mt-2 max-w-md text-sm text-[var(--text-secondary)]">
                        Registers you take and actions you perform in the portal (announcements,
                        gradebook submissions and so on) will be listed here.
                      </p>
                    </div>
                  )}

                  {attendance.length > 0 && (
                    <div className={`${cardClass} overflow-hidden`}>
                      <h2 className="px-5 pt-5 font-display text-lg text-[var(--text-primary)]">
                        Attendance registers
                      </h2>
                      <div className="overflow-x-auto">
                        <table className="mt-3 w-full min-w-[520px] text-sm">
                          <thead>
                            <tr className="border-b border-[var(--border-subtle)] text-left text-xs uppercase tracking-wider text-[var(--text-secondary)]">
                              <th scope="col" className="px-5 py-2 font-bold">
                                Date
                              </th>
                              <th scope="col" className="px-5 py-2 font-bold">
                                Class
                              </th>
                              <th scope="col" className="px-5 py-2 text-center font-bold">
                                Present
                              </th>
                              <th scope="col" className="px-5 py-2 text-center font-bold">
                                Absent
                              </th>
                              <th scope="col" className="px-5 py-2 text-center font-bold">
                                Late
                              </th>
                              <th scope="col" className="px-5 py-2 font-bold">
                                Status
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {attendance.map((row, index) => (
                              <tr
                                key={`${row.date}-${row.className}-${index}`}
                                className="border-b border-[var(--border-subtle)] last:border-0"
                              >
                                <td className="px-5 py-3 whitespace-nowrap text-[var(--text-primary)]">
                                  {formatDate(row.date)}
                                </td>
                                <td className="px-5 py-3 font-bold text-[var(--text-primary)] whitespace-nowrap">
                                  {row.className}
                                </td>
                                <td className="px-5 py-3 text-center text-[var(--text-secondary)]">
                                  {row.present}/{row.total}
                                </td>
                                <td className="px-5 py-3 text-center text-[var(--text-secondary)]">
                                  {row.absent}
                                </td>
                                <td className="px-5 py-3 text-center text-[var(--text-secondary)]">
                                  {row.late}
                                </td>
                                <td className="px-5 py-3">
                                  <span
                                    className={`inline-block rounded-full px-2 py-0.5 text-xs font-bold ${
                                      row.locked
                                        ? "bg-[var(--status-success-bg)] text-[var(--status-success-text)]"
                                        : "bg-[var(--status-warning-bg)] text-[var(--status-warning-text)]"
                                    }`}
                                  >
                                    {row.locked ? "Locked" : "Open"}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {actions.length > 0 && (
                    <div className={`${cardClass} overflow-hidden`}>
                      <h2 className="px-5 pt-5 font-display text-lg text-[var(--text-primary)]">
                        Recent actions
                      </h2>
                      <ul className="mt-3 divide-y divide-[var(--border-subtle)]">
                        {actions.map((row, index) => (
                          <li
                            key={`${row.at}-${row.action}-${index}`}
                            className="flex items-start gap-4 p-5"
                          >
                            <div className="w-10 h-10 rounded-xl bg-famex-lime/10 text-brand-green flex items-center justify-center shrink-0">
                              <FileText size={18} aria-hidden="true" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="font-bold text-sm text-[var(--text-primary)]">
                                {humanise(row.action)}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-[var(--text-secondary)]">
                                <span className="flex items-center gap-1">
                                  <Calendar size={12} aria-hidden="true" /> {formatDate(row.at)}
                                </span>
                                <span className="flex items-center gap-1">
                                  <Clock size={12} aria-hidden="true" /> {formatTime(row.at)}
                                </span>
                                {row.entityType && (
                                  <span className="rounded bg-[var(--surface-disabled)] px-1.5 py-0.5 font-bold">
                                    {humaniseEntity(row.entityType)}
                                  </span>
                                )}
                              </div>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>
      </main>
    </>
  );
}
