"use client";

import { useMemo, useState } from "react";
import PortalTopbar from "@/components/PortalTopbar";
import TeacherSidebar from "@/components/TeacherSidebar";
import { useApi } from "@/lib/useApi";
import { useToast } from "@/components/Toast";
import { useSchoolProfile } from "@/components/SchoolProfileContext";
import {
  AlertCircle,
  Bell,
  Eye,
  GraduationCap,
  LoaderCircle,
  Megaphone,
  Send,
  Sparkles,
  Users,
  UsersRound,
} from "lucide-react";

type TeacherProfile = {
  displayName?: string;
  classes?: { id: string; name: string }[];
};

type Recipients = "STUDENTS" | "PARENTS" | "BOTH";

const RECIPIENT_OPTIONS: { key: Recipients; label: string; desc: string; icon: typeof Users }[] = [
  { key: "STUDENTS", label: "Students", desc: "Students only", icon: GraduationCap },
  { key: "PARENTS", label: "Parents", desc: "Linked parents only", icon: Users },
  { key: "BOTH", label: "Students & parents", desc: "Everyone in the class", icon: UsersRound },
];

const TITLE_MAX = 140;
const MESSAGE_MAX = 4000;

/**
 * Class announcement composer.
 *
 * What was removed, and why:
 *   • "Schedule for later" + date picker — nothing stored or read the date, so
 *     a "scheduled" announcement went out immediately.
 *   • SMS / WhatsApp / Email channel toggles — delivery is an in-portal
 *     notification plus a mobile push; there is no SMS, WhatsApp or email
 *     transport behind this route, so the toggles changed nothing.
 * UserNotification has no schedule or channel columns, so these cannot be
 * honoured without a schema change; a control that silently does nothing is
 * worse than no control.
 *
 * What was fixed:
 *   • Audience — "students" used to be sent as BOTH, so parents received
 *     notices meant only for students. The choice now maps 1:1 to the API.
 *   • Priority — "Urgent" is now sent to the API, which marks the title.
 *   • "Specific Parents" offered no way to pick anyone and always failed with
 *     "Select at least one class". Recipients and classes are now two separate
 *     choices that always combine into something sendable.
 */
export default function BulkAnnouncementPage() {
  const { toast } = useToast();
  const { name: schoolName } = useSchoolProfile();
  const { data, loading, error } = useApi<{ teacher: TeacherProfile }>("/api/teacher/profile");
  const teacher: TeacherProfile = data?.teacher ?? {};

  const [recipients, setRecipients] = useState<Recipients>("STUDENTS");
  const [classScope, setClassScope] = useState<"all" | "specific">("all");
  const [selectedClasses, setSelectedClasses] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [priority, setPriority] = useState<"NORMAL" | "URGENT">("NORMAL");
  const [sending, setSending] = useState(false);

  /**
   * Real classes with real ids. /api/teacher/profile returns
   * `classes: [{ id, name, role, subject }]`; a Map because a teacher assigned
   * to one class for two subjects appears twice.
   */
  const classOptions: { id: string; name: string }[] = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of data?.teacher?.classes || []) {
      if (entry?.id && entry?.name) seen.set(entry.id, entry.name);
    }
    return [...seen].map(([id, name]) => ({ id, name }));
  }, [data]);

  const targetClassIds = classScope === "all" ? classOptions.map((c) => c.id) : selectedClasses;

  const toggleClass = (c: string) => {
    setSelectedClasses((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]));
  };

  const recipientLabel =
    RECIPIENT_OPTIONS.find((option) => option.key === recipients)?.label ?? "Recipients";

  /**
   * One request per class, because the endpoint authorises per class — a
   * teacher must only be able to address classes they are assigned to.
   */
  const handleSend = async () => {
    if (sending) return;
    if (title.trim().length < 2 || message.trim().length < 2) {
      toast("Enter a title and a message.", "warning");
      return;
    }
    if (!targetClassIds.length) {
      toast(
        classOptions.length ? "Select at least one class." : "You have no classes assigned yet.",
        "warning",
      );
      return;
    }

    setSending(true);
    try {
      let delivered = 0;
      const failures: string[] = [];

      for (const classId of targetClassIds) {
        const response = await fetch("/api/teacher/announcements", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId,
            title: title.trim(),
            body: message.trim(),
            audience: recipients,
            priority,
          }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          failures.push(body.error || "failed");
          continue;
        }
        delivered += body.sent || 0;
      }

      if (failures.length === targetClassIds.length) {
        throw new Error(failures[0]);
      }
      toast(
        (delivered
          ? `Announcement sent to ${delivered} recipient(s)`
          : "Sent, but nobody in the selected class(es) has a login yet — 0 recipients") +
          (failures.length ? ` — ${failures.length} class(es) failed.` : "."),
        failures.length || !delivered ? "warning" : "success",
      );
      setTitle("");
      setMessage("");
      setPriority("NORMAL");
    } catch (sendError) {
      toast(sendError instanceof Error ? sendError.message : "Could not send.", "error");
    } finally {
      setSending(false);
    }
  };

  const choiceClass = (active: boolean) =>
    `p-4 rounded-xl border-2 text-left transition-all ${
      active
        ? "bg-famex-lime-pale border-famex-primary"
        : "border-[var(--border-default)] hover:border-famex-primary"
    }`;

  return (
    <>
      <PortalTopbar />
      <main className="bg-[var(--bg-primary)] min-h-screen theme-transition">
        <section className="pt-24 pb-10 bg-brand-navy px-6">
          <div className="mx-auto max-w-7xl">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-famex-lime/20 border border-brand-green/40 text-brand-green text-xs font-bold uppercase tracking-widest mb-3">
              <Megaphone size={11} aria-hidden="true" /> Class Announcement
            </span>
            <h1 className="font-display text-4xl md:text-5xl tracking-widest text-white mb-2">
              CREATE <span className="text-brand-green">ANNOUNCEMENT</span>
            </h1>
            <p className="text-white/85 text-sm">
              Send a notice to the students, parents, or both, of the classes you teach.
            </p>
          </div>
        </section>

        <section className="py-10 px-6">
          <div className="mx-auto max-w-7xl flex flex-col lg:flex-row gap-8">
            <TeacherSidebar />

            <div className="flex-1 min-w-0 grid lg:grid-cols-[1fr_360px] gap-6">
              {/* Main Form */}
              <div className="space-y-6">
                {error && (
                  <p
                    role="alert"
                    className="flex items-start gap-2 rounded-2xl border border-[var(--status-error-border)] bg-[var(--status-error-bg)] p-4 text-sm text-[var(--status-error-text)]"
                  >
                    <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                    Your classes could not be loaded: {error}
                  </p>
                )}

                {/* Audience */}
                <div className="rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 shadow-[var(--card-shadow)]">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 rounded-xl bg-famex-lime/10 text-brand-green flex items-center justify-center">
                      <Users size={18} aria-hidden="true" />
                    </div>
                    <div>
                      <h2 className="font-display text-lg text-[var(--text-primary)]">
                        Choose Audience
                      </h2>
                      <p className="text-xs text-[var(--text-secondary)]">
                        Who should receive this announcement?
                      </p>
                    </div>
                  </div>

                  <fieldset>
                    <legend className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] mb-2">
                      Recipients
                    </legend>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      {RECIPIENT_OPTIONS.map((option) => (
                        <button
                          key={option.key}
                          type="button"
                          aria-pressed={recipients === option.key}
                          onClick={() => setRecipients(option.key)}
                          className={choiceClass(recipients === option.key)}
                        >
                          <option.icon
                            className="mb-2 text-brand-green"
                            size={16}
                            aria-hidden="true"
                          />
                          <div className="font-bold text-[var(--text-primary)] text-sm">
                            {option.label}
                          </div>
                          <div className="text-xs text-[var(--text-secondary)] mt-1">
                            {option.desc}
                          </div>
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <fieldset className="mt-5">
                    <legend className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] mb-2">
                      Classes
                    </legend>
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        aria-pressed={classScope === "all"}
                        onClick={() => setClassScope("all")}
                        className={choiceClass(classScope === "all")}
                      >
                        <div className="font-bold text-[var(--text-primary)] text-sm">
                          All my classes
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] mt-1">
                          {loading ? "Loading…" : `${classOptions.length} class(es)`}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-pressed={classScope === "specific"}
                        onClick={() => setClassScope("specific")}
                        className={choiceClass(classScope === "specific")}
                      >
                        <div className="font-bold text-[var(--text-primary)] text-sm">
                          Specific classes
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] mt-1">
                          {selectedClasses.length} selected
                        </div>
                      </button>
                    </div>

                    {classScope === "specific" && (
                      <div className="mt-4 flex flex-wrap gap-2">
                        {!classOptions.length && !loading && (
                          <p className="text-sm text-[var(--text-secondary)]">
                            You have no classes assigned yet.
                          </p>
                        )}
                        {classOptions.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            aria-pressed={selectedClasses.includes(c.id)}
                            onClick={() => toggleClass(c.id)}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                              selectedClasses.includes(c.id)
                                ? "bg-brand-navy text-white"
                                : "bg-[var(--surface-disabled)] text-[var(--text-primary)] hover:bg-famex-lime-pale"
                            }`}
                          >
                            {c.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </fieldset>
                </div>

                {/* Message */}
                <div className="rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 shadow-[var(--card-shadow)]">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 rounded-xl bg-famex-lime/10 text-brand-green flex items-center justify-center">
                      <Megaphone size={18} aria-hidden="true" />
                    </div>
                    <div>
                      <h2 className="font-display text-lg text-[var(--text-primary)]">
                        Compose Message
                      </h2>
                      <p className="text-xs text-[var(--text-secondary)]">
                        What do you want to announce?
                      </p>
                    </div>
                  </div>

                  <div className="space-y-4">
                    <div>
                      <label
                        htmlFor="announcement-title"
                        className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] block mb-2"
                      >
                        Title (required)
                      </label>
                      <input
                        id="announcement-title"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        maxLength={TITLE_MAX}
                        required
                        placeholder="e.g. Mid-term test reminder"
                        className="w-full p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] text-[var(--input-text)]"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="announcement-message"
                        className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] block mb-2"
                      >
                        Message (required)
                      </label>
                      <textarea
                        id="announcement-message"
                        value={message}
                        onChange={(e) => setMessage(e.target.value)}
                        rows={8}
                        maxLength={MESSAGE_MAX}
                        required
                        aria-describedby="announcement-message-count"
                        placeholder="Type your announcement here…"
                        className="w-full p-4 rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] text-[var(--input-text)] resize-none"
                      />
                      <div
                        id="announcement-message-count"
                        className="text-xs text-[var(--text-secondary)] mt-1 text-right"
                      >
                        {message.length} / {MESSAGE_MAX} characters
                      </div>
                    </div>

                    <fieldset>
                      <legend className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] block mb-2">
                        Priority
                      </legend>
                      <div className="grid grid-cols-2 gap-2">
                        {(
                          [
                            { key: "NORMAL", label: "Normal", icon: Bell },
                            { key: "URGENT", label: "Urgent", icon: AlertCircle },
                          ] as const
                        ).map((p) => (
                          <button
                            key={p.key}
                            type="button"
                            aria-pressed={priority === p.key}
                            onClick={() => setPriority(p.key)}
                            className={`p-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                              priority === p.key
                                ? p.key === "URGENT"
                                  ? "bg-famex-danger text-white"
                                  : "bg-brand-navy text-white"
                                : "bg-[var(--surface-disabled)] text-[var(--text-primary)]"
                            }`}
                          >
                            <p.icon size={12} aria-hidden="true" /> {p.label}
                          </button>
                        ))}
                      </div>
                      <p className="mt-2 text-xs text-[var(--text-secondary)]">
                        Urgent announcements are delivered with “URGENT:” in front of the title.
                      </p>
                    </fieldset>
                  </div>
                </div>

                <p className="flex items-start gap-2 text-xs text-[var(--text-secondary)]">
                  <Bell size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                  Announcements are sent immediately as a portal notification, and as a push
                  notification to recipients who use the mobile app.
                </p>

                {/* Send Button */}
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={sending}
                  className="w-full py-4 rounded-full bg-brand-navy text-white font-bold uppercase tracking-widest text-sm hover:opacity-90 transition-all shadow-lg flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {sending ? (
                    <LoaderCircle className="animate-spin" size={16} aria-hidden="true" />
                  ) : (
                    <Send size={16} aria-hidden="true" />
                  )}
                  {sending ? "Sending…" : "Send Announcement"}
                </button>
              </div>

              {/* Preview Sidebar */}
              <div className="lg:sticky lg:top-24 space-y-4 h-fit">
                <div className="p-5 rounded-2xl bg-gradient-to-br from-brand-navy to-brand-navy-light text-white">
                  <div className="flex items-center gap-2 mb-3">
                    <Eye size={14} className="text-brand-green" aria-hidden="true" />
                    <span className="text-xs font-bold uppercase tracking-widest text-brand-green">
                      Preview
                    </span>
                  </div>

                  <div className="p-4 rounded-xl bg-white/10 border border-white/20">
                    <div className="flex items-center gap-2 mb-2">
                      <Sparkles size={12} className="text-brand-green" aria-hidden="true" />
                      <span className="text-xs uppercase tracking-widest text-brand-green font-bold">
                        {schoolName}
                      </span>
                    </div>
                    <div className="font-bold text-white mb-2 break-words">
                      {priority === "URGENT" ? "URGENT: " : ""}
                      {title || "Your title will appear here"}
                    </div>
                    <div className="text-xs text-white/85 whitespace-pre-line break-words">
                      {message || "Your message will appear here…"}
                    </div>
                    <div className="mt-3 pt-3 border-t border-white/10 text-xs text-white/85">
                      — {teacher.displayName || "You"}
                    </div>
                  </div>
                </div>

                <div className="p-5 rounded-2xl bg-[var(--surface-card)] border border-[var(--border-subtle)]">
                  <h2 className="text-xs font-bold uppercase tracking-widest text-[var(--text-secondary)] mb-3">
                    Delivery Summary
                  </h2>
                  <dl className="space-y-2 text-sm">
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--text-secondary)]">Recipients</dt>
                      <dd className="font-bold text-[var(--text-primary)]">{recipientLabel}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--text-secondary)]">Classes</dt>
                      {/* The real recipient total is only known after sending,
                          so it is reported in the confirmation, not guessed. */}
                      <dd className="font-bold text-[var(--text-primary)]">
                        {targetClassIds.length}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--text-secondary)]">Priority</dt>
                      <dd
                        className={`font-bold ${priority === "URGENT" ? "text-[var(--status-error-text)]" : "text-[var(--text-primary)]"}`}
                      >
                        {priority === "URGENT" ? "Urgent" : "Normal"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--text-secondary)]">Timing</dt>
                      <dd className="font-bold text-[var(--text-primary)]">Immediate</dd>
                    </div>
                  </dl>
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>
    </>
  );
}
