"use client";

import { FormEvent, useId, useState } from "react";
import { Banknote, CheckCircle2, LoaderCircle } from "lucide-react";
import { APPLICATION_FEE_NAIRA } from "@/lib/admissions";

/**
 * "Record fee paid offline" — the only caller of
 * POST /api/admin/admissions/record-fee.
 *
 * Enrolment refuses any applicant whose payment is not PAID, and before this
 * control existed the only thing that could mark an application paid was the
 * Paystack webhook. A family that paid cash at the bursary could be reviewed,
 * pass the entrance assessment, and then never be enrolled.
 *
 * The amount is NOT an input: the route always records the school's fixed
 * application fee, so showing an editable amount would be a control that does
 * nothing. Staff confirm that the fixed amount was received instead.
 *
 * Two steps on purpose (details -> confirm): this is a manual, audit-logged
 * money override, and it cannot be undone from the UI.
 */

const METHODS = [
  { value: "CASH", label: "Cash" },
  { value: "BANK_TRANSFER", label: "Bank transfer" },
  { value: "POS", label: "POS" },
] as const;

type Method = (typeof METHODS)[number]["value"];

const naira = new Intl.NumberFormat("en-NG", {
  style: "currency",
  currency: "NGN",
  maximumFractionDigits: 0,
});

const fieldClass =
  "mt-2 w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] p-3 text-sm font-normal normal-case tracking-normal text-[var(--input-text)]";

export default function RecordOfflineFee({
  applicationId,
  applicantName,
  onRecorded,
}: {
  applicationId: string;
  applicantName: string;
  /** Called after the server confirms the fee is recorded (or already was). */
  onRecorded: (_message: string) => void;
}) {
  const uid = useId();
  const [step, setStep] = useState<"details" | "confirm">("details");
  const [method, setMethod] = useState<Method>("CASH");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [received, setReceived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const amountLabel = naira.format(APPLICATION_FEE_NAIRA);
  const methodLabel = METHODS.find((m) => m.value === method)?.label ?? method;
  const trimmedReference = reference.trim();

  function review(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (trimmedReference.length < 2) {
      setError("Enter the teller number, POS slip or transfer reference (at least 2 characters).");
      return;
    }
    if (!received) {
      setError(`Confirm that ${amountLabel} was received before continuing.`);
      return;
    }
    setStep("confirm");
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/admin/admissions/record-fee", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          applicationId,
          method,
          reference: trimmedReference,
          note: note.trim() || undefined,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
      };
      if (!response.ok) {
        throw new Error(body.error || "Could not record the payment. Nothing was changed.");
      }
      onRecorded(body.message || "Application fee recorded. This applicant can now be enrolled.");
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Could not record the payment. Nothing was changed.",
      );
      setStep("details");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby={`${uid}-title`}
      className="mt-6 rounded-3xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-5"
    >
      <div className="flex items-center gap-2 text-[var(--status-warning-text)]">
        <Banknote size={18} aria-hidden="true" />
        <h3 id={`${uid}-title`} className="font-display text-xl tracking-widest">
          RECORD FEE PAID OFFLINE
        </h3>
      </div>
      <p className="mt-2 text-xs text-[var(--text-secondary)]">
        The application fee has not been verified, so this applicant cannot be enrolled yet. If the
        family paid at the school (cash, bank transfer or POS), record it here. The entry is
        audit-logged against your account.
      </p>

      {error && (
        <p
          role="alert"
          className="mt-4 rounded-xl border border-[var(--status-error-border)] bg-[var(--status-error-bg)] p-3 text-sm text-[var(--status-error-text)]"
        >
          {error}
        </p>
      )}

      {step === "details" ? (
        <form onSubmit={review} className="mt-4 grid gap-4 sm:grid-cols-2" noValidate>
          <div className="text-xs font-bold uppercase tracking-wider">
            <span id={`${uid}-amount-label`}>Amount</span>
            <p
              aria-labelledby={`${uid}-amount-label`}
              className="mt-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-disabled)] p-3 text-sm normal-case tracking-normal"
            >
              {amountLabel}{" "}
              <span className="font-normal text-[var(--text-secondary)]">
                — fixed application fee
              </span>
            </p>
          </div>
          <label htmlFor={`${uid}-method`} className="text-xs font-bold uppercase tracking-wider">
            Payment method
            <select
              id={`${uid}-method`}
              value={method}
              onChange={(event) => setMethod(event.target.value as Method)}
              className={fieldClass}
            >
              {METHODS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label
            htmlFor={`${uid}-reference`}
            className="text-xs font-bold uppercase tracking-wider sm:col-span-2"
          >
            Reference
            <input
              id={`${uid}-reference`}
              value={reference}
              onChange={(event) => setReference(event.target.value)}
              maxLength={120}
              required
              aria-describedby={`${uid}-reference-hint`}
              className={fieldClass}
            />
            <span
              id={`${uid}-reference-hint`}
              className="mt-1 block text-xs font-normal normal-case tracking-normal text-[var(--text-secondary)]"
            >
              Teller number, POS slip number or transfer narration.
            </span>
          </label>
          <label
            htmlFor={`${uid}-note`}
            className="text-xs font-bold uppercase tracking-wider sm:col-span-2"
          >
            Note (optional)
            <textarea
              id={`${uid}-note`}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={300}
              rows={2}
              className={fieldClass}
            />
          </label>
          <label
            htmlFor={`${uid}-received`}
            className="flex items-start gap-2 text-sm sm:col-span-2"
          >
            <input
              id={`${uid}-received`}
              type="checkbox"
              checked={received}
              onChange={(event) => setReceived(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-brand-green"
            />
            <span>
              I confirm the school received {amountLabel} for {applicantName}.
            </span>
          </label>
          <button
            type="submit"
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-brand-navy py-3 text-xs font-bold uppercase tracking-widest text-white sm:col-span-2"
          >
            Review payment
          </button>
        </form>
      ) : (
        <div className="mt-4">
          <dl className="grid gap-x-4 gap-y-2 rounded-2xl bg-[var(--surface-card)] p-4 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="font-bold">Applicant</dt>
            <dd>
              {applicantName} <span className="font-mono text-xs">({applicationId})</span>
            </dd>
            <dt className="font-bold">Amount</dt>
            <dd>{amountLabel}</dd>
            <dt className="font-bold">Method</dt>
            <dd>{methodLabel}</dd>
            <dt className="font-bold">Reference</dt>
            <dd className="break-all">{trimmedReference}</dd>
            {note.trim() && (
              <>
                <dt className="font-bold">Note</dt>
                <dd>{note.trim()}</dd>
              </>
            )}
          </dl>
          <p className="mt-3 text-xs text-[var(--text-secondary)]">
            This marks the application fee as paid and cannot be undone from this screen.
          </p>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row">
            <button
              type="button"
              disabled={busy}
              onClick={() => setStep("details")}
              className="inline-flex flex-1 items-center justify-center rounded-full border border-[var(--btn-outline-border)] py-3 text-xs font-bold uppercase tracking-widest text-[var(--btn-outline-text)] disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit()}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-brand-navy py-3 text-xs font-bold uppercase tracking-widest text-white disabled:opacity-50"
            >
              {busy ? (
                <LoaderCircle className="animate-spin" size={16} aria-hidden="true" />
              ) : (
                <CheckCircle2 size={16} aria-hidden="true" />
              )}
              {busy ? "Recording…" : `Confirm ${amountLabel} received`}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
