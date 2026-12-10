import {
  FeeInvoiceStatus,
  FeePaymentMethod,
  FeePaymentStatus,
  FeeRefundStatus,
  PaymentProvider,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { computeInvoiceStatus, generateUniqueReceiptNumber } from "@/lib/finance";
import { postPaymentReceipt, postFeeRefund } from "@/lib/ledger-postings";
import { KOBO_PER_NAIRA } from "@/lib/money";

/**
 * Atomically post a completed school-fee payment — and (B-04) bind every
 * replay to the attempt and document it was meant for.
 *
 * The audit's P0, in one sentence: this function used to find an existing
 * payment by `reference` alone and return it as a replay before validating
 * anything, so a duplicate or conflicting reference could be reported as
 * success for the wrong school, invoice, student, amount or method. The
 * state machine below fixes that and the two related holes (an already-PAID
 * attempt being rebound to a different payment, and concurrent webhook +
 * browser verify both posting):
 *
 *   1. RESOLVE AND LOCK THE ATTEMPT FIRST. A PAID attempt can only ever
 *      return the payment posted against its own reference, and only if
 *      every immutable field matches; FAILED/ABANDONED attempts never post.
 *   2. COMPARE EVERY IMMUTABLE FIELD on a reference hit. Exact match →
 *      replay (success, idempotent). Any difference → `conflict`, never
 *      success — the caller answers 409 and the attempt stays untouched.
 *   3. TRANSITION ATTEMPT AND PAYMENT ATOMICALLY. The attempt moves
 *      PENDING → PAID with a guarded `updateMany` inside the same
 *      transaction as the payment, the invoice draw-down and the ledger
 *      journal, so two concurrent completions of one attempt cannot both
 *      commit: the loser's guard count is 0 and its whole posting rolls
 *      back. A payment that is not in the ledger does not exist, and a
 *      posting that fails rolls the payment back with it (Rule 10).
 *
 * Offline entries (fee-guard) are untouched by this path: they stay
 * PENDING_REVIEW until `completeOfflineReviewPayment` settles them.
 *
 *   4. MONEY THE GATEWAY ALREADY CHARGED IS NEVER DROPPED. When a Paystack
 *      charge cannot be posted because the invoice no longer owes that much
 *      (two checkouts paid one invoice; a bursar took cash in between; the
 *      invoice was cancelled), the posting transaction rolls back — and used
 *      to leave NOTHING behind: the webhook answered 500 until Paystack gave
 *      up, and the family's money existed only on the gateway dashboard. Now
 *      a second, separately committed transaction records the charge as a
 *      PENDING_REVIEW payment (`outcome: "held"`), the attempt moves to PAID
 *      so it stops blocking new checkouts, and the bursar's review queue
 *      settles it — applying what the invoice still owes and holding the rest
 *      as a credit (`completeOfflineReviewPayment`).
 */
export type FeePaymentPostResult =
  | { outcome: "posted"; payment: FeePaymentShape; creditExcessNaira: number }
  | { outcome: "replay"; payment: FeePaymentShape; creditExcessNaira: number }
  /** Charged by the gateway but not postable — recorded PENDING_REVIEW for the bursar. */
  | { outcome: "held"; payment: FeePaymentShape; creditExcessNaira: number }
  | {
      outcome: "conflict";
      code:
        | "REFERENCE_BOUND_ELSEWHERE"
        | "ATTEMPT_ALREADY_PAID"
        | "ATTEMPT_NOT_POSTABLE"
        | "ATTEMPT_FIELD_MISMATCH";
      detail: string;
      existingPaymentId?: string;
    };

/** The fields a replay must match exactly, or it is a conflict. */
type Binding = {
  schoolId: string;
  invoiceId: string;
  studentProfileId: string;
  amount: number;
  method: FeePaymentMethod;
};

type FeePaymentShape = {
  id: string;
  schoolId: string;
  invoiceId: string;
  studentProfileId: string;
  parentProfileId: string | null;
  amount: number;
  method: FeePaymentMethod;
  status: FeePaymentStatus;
  reference: string;
  receiptNumber: string;
  paidAt: Date;
};

/**
 * The invoice could not absorb this payment (balance moved, or the invoice is
 * no longer open). For a gateway charge this is a HOLD, not a failure.
 */
class InvoiceNotPostableError extends Error {}

/** A payment row found under this reference: completed is a replay, queued is a hold. */
function replayOutcome(payment: FeePaymentShape): Extract<
  FeePaymentPostResult,
  { outcome: "replay" | "held" }
> {
  return payment.status === FeePaymentStatus.PENDING_REVIEW
    ? { outcome: "held", payment, creditExcessNaira: 0 }
    : { outcome: "replay", payment, creditExcessNaira: 0 };
}

function bindingsMatch(payment: Binding, input: Binding): boolean {
  return (
    payment.schoolId === input.schoolId &&
    payment.invoiceId === input.invoiceId &&
    payment.studentProfileId === input.studentProfileId &&
    payment.amount === input.amount &&
    payment.method === input.method
  );
}

export async function postCompletedFeePayment(input: {
  attemptId?: string;
  schoolId: string;
  invoiceId: string;
  studentProfileId: string;
  parentProfileId?: string | null;
  amount: number;
  method: FeePaymentMethod;
  reference: string;
  providerData?: Prisma.InputJsonValue;
  actorUserId?: string | null;
  /**
   * Deliberate overpayment (F5-11): the bursar chose "pay extra / carry
   * forward". The excess becomes a FeeCredit (liability, 2000). Online
   * payments never set this — the parent intent route caps the amount at
   * balanceDue, so an online excess cannot be invented by a client.
   */
  allowExcessAsCredit?: boolean;
}): Promise<FeePaymentPostResult> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error("Payment amount must be a positive integer (kobo/naira units as stored).");
  }
  const binding: Binding = {
    schoolId: input.schoolId,
    invoiceId: input.invoiceId,
    studentProfileId: input.studentProfileId,
    amount: input.amount,
    method: input.method,
  };

  try {
    return await postInOneTransaction(input, binding);
  } catch (error) {
    // Only a charge the GATEWAY already took is held: cash that was refused
    // is still in the bursar's hand, and a bank-transfer attempt stays
    // PENDING in the review queue — both are told the truth by the throw.
    if (
      error instanceof InvoiceNotPostableError &&
      input.method === FeePaymentMethod.PAYSTACK &&
      input.attemptId
    ) {
      return holdGatewayPaymentForReview({ ...input, attemptId: input.attemptId }, error.message);
    }
    throw error;
  }
}

type PostInput = Parameters<typeof postCompletedFeePayment>[0];

async function postInOneTransaction(
  input: PostInput,
  binding: Binding,
): Promise<FeePaymentPostResult> {
  return prisma.$transaction(async (tx) => {
    // ── 1. Resolve and lock the server-created attempt FIRST ──
    if (input.attemptId) {
      const attempt = await tx.feePaymentAttempt.findFirst({
        where: { id: input.attemptId, schoolId: input.schoolId },
      });
      if (!attempt) {
        throw new Error("The payment attempt could not be found for this school.");
      }
      // The attempt's own immutable fields are part of the binding: a caller
      // that re-points an attempt at another invoice/student/amount is a
      // conflict, not a payment.
      if (
        attempt.invoiceId !== input.invoiceId ||
        attempt.studentProfileId !== input.studentProfileId ||
        attempt.amount !== input.amount
      ) {
        return conflict(tx, input, "ATTEMPT_FIELD_MISMATCH", attempt.id);
      }
      if (attempt.status === PaymentStatus.PAID) {
        const paid = await tx.feePayment.findUnique({
          where: { reference: attempt.reference },
        });
        if (paid && bindingsMatch(paid, binding) && paid.reference === input.reference) {
          return replayOutcome(paid);
        }
        return conflict(tx, input, "ATTEMPT_ALREADY_PAID", attempt.id, paid?.id);
      }
      if (attempt.status !== PaymentStatus.PENDING) {
        // FAILED / ABANDONED: money that the provider definitively refused,
        // or an attempt the school abandoned, must never post from a replay.
        return conflict(tx, input, "ATTEMPT_NOT_POSTABLE", attempt.id);
      }
    }

    // ── 2. A reference hit is a replay ONLY on an exact binding match ──
    const existing = await tx.feePayment.findUnique({ where: { reference: input.reference } });
    if (existing) {
      if (!bindingsMatch(existing, binding)) {
        return conflict(tx, input, "REFERENCE_BOUND_ELSEWHERE", input.attemptId, existing.id);
      }
      // True replay: settle the attempt too (guarded; already-PAID is fine
      // because that is exactly the state this replay represents).
      if (input.attemptId) {
        const moved = await tx.feePaymentAttempt.updateMany({
          where: { id: input.attemptId, status: PaymentStatus.PENDING },
          data: { status: PaymentStatus.PAID, providerData: input.providerData },
        });
        if (moved.count > 1) throw new Error("Attempt transition matched multiple rows.");
      }
      return replayOutcome(existing);
    }

    // ── 3. Post: invoice draw-down, document, ledger, attempt — one tx ──
    // F5-11: only the part that settles the invoice touches the
    // receivable; a deliberate excess is held as a credit balance.
    let applied = input.amount;
    let creditExcess = 0;
    if (input.allowExcessAsCredit) {
      const current = await tx.feeInvoice.findFirst({
        where: { id: input.invoiceId, schoolId: input.schoolId },
        select: { balanceDue: true },
      });
      if (!current) {
        throw new Error("The invoice could not be found for this payment.");
      }
      applied = Math.min(input.amount, Math.max(current.balanceDue, 0));
      creditExcess = input.amount - applied;
      if (applied === 0 && creditExcess === input.amount) {
        throw new Error(
          "This invoice is already fully settled. The whole payment has been held for finance review.",
        );
      }
    }

    const reserved = await tx.feeInvoice.updateMany({
      where: {
        id: input.invoiceId,
        schoolId: input.schoolId,
        balanceDue: { gte: applied },
        status: {
          in: [FeeInvoiceStatus.UNPAID, FeeInvoiceStatus.PARTIAL, FeeInvoiceStatus.OVERDUE],
        },
      },
      data: {
        amountPaid: { increment: applied },
        balanceDue: { decrement: applied },
      },
    });

    if (reserved.count !== 1) {
      throw new InvoiceNotPostableError(
        "The invoice balance changed before this payment could be posted. It has been held for finance review.",
      );
    }

    const invoice = await tx.feeInvoice.findUniqueOrThrow({ where: { id: input.invoiceId } });
    const status = computeInvoiceStatus(
      invoice.totalAmount,
      invoice.amountPaid,
      invoice.dueDate,
      (invoice.amountDiscounted ?? 0) + (invoice.amountCredited ?? 0),
    );
    await tx.feeInvoice.update({ where: { id: invoice.id }, data: { status } });

    const payment = await tx.feePayment.create({
      data: {
        schoolId: input.schoolId,
        invoiceId: input.invoiceId,
        studentProfileId: input.studentProfileId,
        parentProfileId: input.parentProfileId || null,
        amount: input.amount,
        method: input.method,
        status: FeePaymentStatus.COMPLETED,
        reference: input.reference,
        receiptNumber: await generateUniqueReceiptNumber(),
        providerData: input.providerData,
      },
    });

    // Rule 10: the document and its posting commit together — including
    // the credit document when part of the payment was an overpayment.
    await postPaymentReceipt(tx, {
      schoolId: input.schoolId,
      paymentId: payment.id,
      receiptNumber: payment.receiptNumber,
      reference: input.reference,
      amountNaira: input.amount,
      method: input.method,
      studentProfileId: input.studentProfileId,
      actorUserId: input.actorUserId ?? null,
      paidAt: payment.paidAt,
      creditNaira: creditExcess,
    });

    if (creditExcess > 0) {
      await tx.feeCredit.create({
        data: {
          schoolId: input.schoolId,
          studentProfileId: input.studentProfileId,
          parentProfileId: input.parentProfileId || null,
          amountNaira: creditExcess,
          amountRemainingNaira: creditExcess,
          sourcePaymentId: payment.id,
          createdByUserId: input.actorUserId || null,
        },
      });
    }

    if (input.attemptId) {
      // The guard that makes concurrent webhook + browser verify safe: the
      // attempt is still PENDING in this transaction's snapshot, and only
      // one committing transaction can win the PENDING → PAID move. The
      // loser rolls back its entire posting (payment, journal, draw-down).
      const moved = await tx.feePaymentAttempt.updateMany({
        where: { id: input.attemptId, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.PAID, providerData: input.providerData },
      });
      if (moved.count !== 1) {
        throw new Error(
          "This payment attempt was already settled by another request. The duplicate posting has been rolled back.",
        );
      }
    }

    await tx.auditLog.create({
      data: {
        schoolId: input.schoolId,
        actorUserId: input.actorUserId || null,
        action: "FEE_PAYMENT_POSTED",
        entityType: "FeePayment",
        entityId: payment.id,
        metadata: {
          reference: input.reference,
          amount: input.amount,
          invoiceId: input.invoiceId,
          method: input.method,
          creditExcessNaira: creditExcess,
          attemptId: input.attemptId ?? null,
          replay: false,
        },
      },
    });

    return { outcome: "posted" as const, payment, creditExcessNaira: creditExcess };
  });
}

/**
 * Record a gateway charge that could not be posted — in its OWN transaction,
 * after the posting transaction has rolled back.
 *
 * Nothing is drawn down and no journal is written: the money is real but its
 * destination is a bursar's decision (settle what is owed, credit the rest,
 * or refund it through the gateway). What this guarantees is that the charge
 * is IN THE DATABASE, on the review queue, under its own reference and
 * receipt number — and that the webhook can answer 200.
 *
 * Idempotent: the attempt moves PENDING → PAID under a guard and the payment
 * reference is unique, so a re-delivered webhook (or the browser verify
 * racing it) finds the held row and returns it.
 */
async function holdGatewayPaymentForReview(
  input: PostInput & { attemptId: string },
  reason: string,
): Promise<FeePaymentPostResult> {
  const binding: Binding = {
    schoolId: input.schoolId,
    invoiceId: input.invoiceId,
    studentProfileId: input.studentProfileId,
    amount: input.amount,
    method: input.method,
  };
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.feePayment.findUnique({ where: { reference: input.reference } });
      if (existing) {
        return bindingsMatch(existing, binding)
          ? replayOutcome(existing)
          : conflict(tx, input, "REFERENCE_BOUND_ELSEWHERE", input.attemptId, existing.id);
      }
      const moved = await tx.feePaymentAttempt.updateMany({
        where: { id: input.attemptId, schoolId: input.schoolId, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.PAID, providerData: input.providerData },
      });
      if (moved.count !== 1) {
        // Settled or failed by another request between the two transactions.
        return conflict(tx, input, "ATTEMPT_NOT_POSTABLE", input.attemptId);
      }
      const payment = await tx.feePayment.create({
        data: {
          schoolId: input.schoolId,
          invoiceId: input.invoiceId,
          studentProfileId: input.studentProfileId,
          parentProfileId: input.parentProfileId || null,
          amount: input.amount,
          method: input.method,
          status: FeePaymentStatus.PENDING_REVIEW,
          reference: input.reference,
          receiptNumber: await generateUniqueReceiptNumber(),
          providerData: input.providerData,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId: input.schoolId,
          actorUserId: input.actorUserId || null,
          action: "FEE_PAYMENT_HELD_FOR_REVIEW",
          entityType: "FeePayment",
          entityId: payment.id,
          metadata: {
            reference: input.reference,
            amount: input.amount,
            invoiceId: input.invoiceId,
            method: input.method,
            attemptId: input.attemptId,
            reason,
          },
        },
      });
      return { outcome: "held" as const, payment, creditExcessNaira: 0 };
    });
  } catch (error) {
    // Webhook and browser verify held the same charge at the same moment:
    // the unique reference refused the second row. The first one is the hold.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const held = await prisma.feePayment.findUnique({ where: { reference: input.reference } });
      if (held && bindingsMatch(held, binding)) return replayOutcome(held);
    }
    throw error;
  }
}

type ConflictResult = Extract<FeePaymentPostResult, { outcome: "conflict" }>;

/** Record the conflict in the audit trail and return it to the caller. */
async function conflict(
  tx: Prisma.TransactionClient,
  input: { schoolId: string; reference: string; amount: number; invoiceId: string },
  code: ConflictResult["code"],
  attemptId?: string,
  existingPaymentId?: string,
): Promise<ConflictResult> {
  const detail = {
    REFERENCE_BOUND_ELSEWHERE:
      "This payment reference is already bound to a different invoice, student or amount. It has NOT been posted; finance must reconcile it.",
    ATTEMPT_ALREADY_PAID:
      "This payment attempt is already settled against a different document. It has NOT been posted again.",
    ATTEMPT_NOT_POSTABLE:
      "This payment attempt is failed or abandoned and can never post. Record the money through a new attempt.",
    ATTEMPT_FIELD_MISMATCH:
      "The payment attempt does not match the document it was posted for. It has NOT been posted.",
  }[code];
  await tx.auditLog.create({
    data: {
      schoolId: input.schoolId,
      actorUserId: null,
      action: "FEE_PAYMENT_REFERENCE_CONFLICT",
      entityType: "FeePaymentAttempt",
      entityId: attemptId ?? existingPaymentId ?? input.reference,
      metadata: { code, reference: input.reference, amount: input.amount, existingPaymentId },
    },
  });
  return { outcome: "conflict", code, detail, existingPaymentId };
}

/**
 * B-04: first-class completion of an offline (fee-guard) PENDING_REVIEW
 * payment. The release gate says offline entries stay unverified until a
 * bursar flips them; before this, nothing flipped them — the queue was a
 * dead end. Settling draws the invoice down and posts the receipt journal
 * in the same transaction, guarded so two bursars clicking approve settle
 * it once. A balance that moved underneath leaves the payment in
 * PENDING_REVIEW (throw → rollback) rather than half-settled.
 */
export async function completeOfflineReviewPayment(input: {
  paymentId: string;
  schoolId: string;
  actorUserId: string;
  note?: string | null;
}): Promise<FeePaymentPostResult> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.feePayment.findFirst({
      where: { id: input.paymentId, schoolId: input.schoolId },
    });
    if (!payment) throw new Error("The queued payment could not be found for this school.");
    if (payment.status === FeePaymentStatus.COMPLETED) {
      return { outcome: "replay" as const, payment, creditExcessNaira: 0 };
    }
    if (payment.status !== FeePaymentStatus.PENDING_REVIEW) {
      return {
        outcome: "conflict" as const,
        code: "ATTEMPT_NOT_POSTABLE" as const,
        detail: "This queued payment was already decided and cannot be approved again.",
        existingPaymentId: payment.id,
      };
    }

    // A held GATEWAY charge is money the school already has, and it is on
    // this queue precisely because the invoice could not absorb all of it.
    // So it settles what the invoice still owes and the rest becomes a credit
    // balance (liability 2000) — never a second refusal. Offline cash keeps
    // the strict rule: it must fit the balance or it stays queued.
    const openStatuses: FeeInvoiceStatus[] = [
      FeeInvoiceStatus.UNPAID,
      FeeInvoiceStatus.PARTIAL,
      FeeInvoiceStatus.OVERDUE,
    ];
    let applied = payment.amount;
    if (payment.method === FeePaymentMethod.PAYSTACK) {
      const current = await tx.feeInvoice.findFirst({
        where: { id: payment.invoiceId, schoolId: input.schoolId },
        select: { balanceDue: true, status: true },
      });
      if (!current) throw new Error("The invoice behind this queued payment could not be found.");
      applied = openStatuses.includes(current.status)
        ? Math.min(payment.amount, Math.max(current.balanceDue, 0))
        : 0;
    }
    const creditExcess = payment.amount - applied;

    if (applied > 0) {
      const reserved = await tx.feeInvoice.updateMany({
        where: {
          id: payment.invoiceId,
          schoolId: input.schoolId,
          balanceDue: { gte: applied },
          status: { in: openStatuses },
        },
        data: {
          amountPaid: { increment: applied },
          balanceDue: { decrement: applied },
        },
      });
      if (reserved.count !== 1) {
        throw new Error(
          "The invoice balance changed before this queued payment could be settled. It stays queued for review.",
        );
      }
      const invoice = await tx.feeInvoice.findUniqueOrThrow({ where: { id: payment.invoiceId } });
      const invoiceStatus = computeInvoiceStatus(
        invoice.totalAmount,
        invoice.amountPaid,
        invoice.dueDate,
        (invoice.amountDiscounted ?? 0) + (invoice.amountCredited ?? 0),
      );
      await tx.feeInvoice.update({ where: { id: invoice.id }, data: { status: invoiceStatus } });
    }

    const settled = await tx.feePayment.updateMany({
      where: { id: payment.id, status: FeePaymentStatus.PENDING_REVIEW },
      data: { status: FeePaymentStatus.COMPLETED, paidAt: new Date() },
    });
    if (settled.count !== 1) {
      throw new Error("This queued payment was decided by another reviewer at the same time.");
    }

    await postPaymentReceipt(tx, {
      schoolId: input.schoolId,
      paymentId: payment.id,
      receiptNumber: payment.receiptNumber,
      reference: payment.reference,
      amountNaira: payment.amount,
      method: payment.method,
      studentProfileId: payment.studentProfileId,
      actorUserId: input.actorUserId,
      paidAt: new Date(),
      creditNaira: creditExcess,
    });

    if (creditExcess > 0) {
      await tx.feeCredit.create({
        data: {
          schoolId: input.schoolId,
          studentProfileId: payment.studentProfileId,
          parentProfileId: payment.parentProfileId || null,
          amountNaira: creditExcess,
          amountRemainingNaira: creditExcess,
          sourcePaymentId: payment.id,
          createdByUserId: input.actorUserId,
        },
      });
    }

    await tx.auditLog.create({
      data: {
        schoolId: input.schoolId,
        actorUserId: input.actorUserId,
        action: "OFFLINE_PAYMENT_REVIEW_APPROVED",
        entityType: "FeePayment",
        entityId: payment.id,
        metadata: {
          reference: payment.reference,
          amount: payment.amount,
          appliedNaira: applied,
          creditExcessNaira: creditExcess,
          note: input.note ?? null,
        },
      },
    });
    return {
      outcome: "posted" as const,
      payment: { ...payment, status: FeePaymentStatus.COMPLETED },
      creditExcessNaira: creditExcess,
    };
  });
}

/**
 * B-04: first-class rejection of a queued offline payment. The document is
 * never deleted (Rule 9) — it moves PENDING_REVIEW → FAILED with the
 * reviewer and reason on the audit trail, and no invoice or ledger effect
 * ever existed to reverse.
 */
export async function rejectOfflineReviewPayment(input: {
  paymentId: string;
  schoolId: string;
  actorUserId: string;
  note?: string | null;
}): Promise<{ outcome: "rejected" | "replay" | "conflict"; detail?: string }> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.feePayment.findFirst({
      where: { id: input.paymentId, schoolId: input.schoolId },
    });
    if (!payment) throw new Error("The queued payment could not be found for this school.");
    if (payment.status === FeePaymentStatus.FAILED) {
      return { outcome: "replay" as const };
    }
    if (payment.status !== FeePaymentStatus.PENDING_REVIEW) {
      return {
        outcome: "conflict" as const,
        detail: "This queued payment was already decided and cannot be rejected.",
      };
    }
    if (payment.method === FeePaymentMethod.PAYSTACK) {
      // The gateway has already taken this money. Marking it FAILED would
      // erase the only record that the school holds it. Complete it (the
      // part the invoice does not owe becomes a credit) and, if the family
      // should get it back, refund it from the refunds screen.
      return {
        outcome: "conflict" as const,
        detail:
          "This payment was charged by the gateway, so it cannot be rejected. Complete it — anything the invoice does not owe is held as a credit — and raise a refund if the money should go back.",
      };
    }
    const moved = await tx.feePayment.updateMany({
      where: { id: payment.id, status: FeePaymentStatus.PENDING_REVIEW },
      data: { status: FeePaymentStatus.FAILED },
    });
    if (moved.count !== 1) {
      throw new Error("This queued payment was decided by another reviewer at the same time.");
    }
    await tx.auditLog.create({
      data: {
        schoolId: input.schoolId,
        actorUserId: input.actorUserId,
        action: "OFFLINE_PAYMENT_REVIEW_REJECTED",
        entityType: "FeePayment",
        entityId: payment.id,
        metadata: {
          reference: payment.reference,
          amount: payment.amount,
          note: input.note ?? null,
        },
      },
    });
    return { outcome: "rejected" as const };
  });
}

/**
 * B-04: provider-driven reversal (Paystack `refund.processed` /
 * `chargeback.success`). Previously the webhook ignored both events, so a
 * reversed charge stayed a COMPLETED receipt forever — concealed money.
 * A reversal posts its own FeeRefund document (Rule 10 source document,
 * requestedByUserId null = provider-initiated, migration
 * 20261110120000) and books the refund journal; the invoice is NOT
 * reopened (the F5-13 convention decideRefund and verify:ledger pin) and
 * the payment row is never deleted (Rule 9). Full reversals move the
 * payment to REFUNDED; partial ones stay COMPLETED with the refund
 * document and journal carrying the part returned.
 */
export async function postPaymentReversal(input: {
  reference: string;
  kind: "REFUND" | "CHARGEBACK";
  /**
   * Exact kobo reversed, as the provider reported it — NOT floored to naira.
   * A sub-₦1 reversal is a real reversal; flooring it to 0 used to throw and
   * loop the webhook for ever.
   */
  amountKobo: number;
  /**
   * The provider's own event/record id (Rule 4 idempotency key). Unique on
   * FeeRefund, so a retried webhook — including a PARTIAL reversal, which
   * leaves the payment COMPLETED and cannot be deduplicated by status —
   * posts exactly one refund document, one restoration, one journal.
   */
  providerEventId?: string | null;
  providerData?: Prisma.InputJsonValue;
}): Promise<{
  outcome: "reversed" | "replay" | "conflict" | "unknown-reference";
  detail?: string;
}> {
  if (!Number.isSafeInteger(input.amountKobo) || input.amountKobo <= 0) {
    throw new Error("Reversal amount must be a positive integer number of kobo.");
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const payment = await tx.feePayment.findUnique({ where: { reference: input.reference } });
      if (!payment) return { outcome: "unknown-reference" as const };
      if (payment.status === FeePaymentStatus.REFUNDED) {
        return { outcome: "replay" as const };
      }
      if (payment.status !== FeePaymentStatus.COMPLETED) {
        return {
          outcome: "conflict" as const,
          detail: "Only a completed payment can be reversed by a provider event.",
        };
      }
      // Provider-event dedup: the same reversal delivered twice is a replay,
      // even when the first delivery only partially reversed the payment.
      if (input.providerEventId) {
        const seen = await tx.feeRefund.findFirst({
          where: { providerEventId: input.providerEventId },
          select: { id: true },
        });
        if (seen) return { outcome: "replay" as const };
      }

      // Cap the CUMULATIVE reversal at the payment. Each partial refund
      // arrives under its own event id, so the per-event dedup above cannot
      // stop three ₦40,000 refunds against one ₦100,000 payment — and a
      // single `Math.min(this, payment.amount)` capped each one alone. The
      // row lock serialises concurrent deliveries so two of them cannot both
      // read the same "already reversed" total.
      await tx.$queryRaw`SELECT "id" FROM "FeePayment" WHERE "id" = ${payment.id} FOR UPDATE`;
      const prior = await tx.feeRefund.findMany({
        where: { paymentId: payment.id, status: FeeRefundStatus.APPROVED },
        select: { amountNaira: true, koboRemainder: true },
      });
      const paymentKobo = payment.amount * KOBO_PER_NAIRA;
      const alreadyKobo = (prior ?? []).reduce(
        (sum, row) => sum + row.amountNaira * KOBO_PER_NAIRA + (row.koboRemainder ?? 0),
        0,
      );
      const remainingKobo = paymentKobo - alreadyKobo;
      if (remainingKobo <= 0) {
        return {
          outcome: "conflict" as const,
          detail:
            "Refunds already recorded against this payment add up to its full amount. This reversal was NOT posted; finance must reconcile it with the gateway.",
        };
      }
      const reversedKobo = Math.min(input.amountKobo, remainingKobo);
      const reversed = Math.floor(reversedKobo / KOBO_PER_NAIRA);
      const koboRemainder = reversedKobo % KOBO_PER_NAIRA;
      const full = alreadyKobo + reversedKobo >= paymentKobo;

      const refund = await tx.feeRefund.create({
        data: {
          schoolId: payment.schoolId,
          paymentId: payment.id,
          invoiceId: payment.invoiceId,
          studentProfileId: payment.studentProfileId,
          amountNaira: reversed,
          koboRemainder,
          reason:
            input.kind === "CHARGEBACK"
              ? `Provider chargeback against ${payment.reference}.`
              : `Provider refund processed against ${payment.reference}.`,
          status: FeeRefundStatus.APPROVED,
          requestedByUserId: null,
          approvedAt: new Date(),
          providerEventId: input.providerEventId ?? null,
        },
      });

      if (full) {
        const moved = await tx.feePayment.updateMany({
          where: { id: payment.id, status: FeePaymentStatus.COMPLETED },
          data: { status: FeePaymentStatus.REFUNDED, providerData: input.providerData },
        });
        if (moved.count !== 1) {
          throw new Error("This payment was reversed by another event at the same time.");
        }
      }

      // The invoice is deliberately NOT reopened — the exact F5-13 convention
      // decideRefund follows and verify:ledger pins: income nets through the
      // refunds account, and the receivable ledger keeps reconciling with the
      // documents to the kobo. A family that owes again after a chargeback is
      // a bursary decision (re-invoice/adjust), never a silent side effect of
      // a webhook.
      await postFeeRefund(tx, {
        schoolId: payment.schoolId,
        refundId: refund.id,
        paymentReference: payment.reference,
        receiptNumber: payment.receiptNumber,
        amountNaira: reversed,
        koboRemainder,
        method: payment.method,
        studentProfileId: payment.studentProfileId,
        actorUserId: null,
      });

      await tx.auditLog.create({
        data: {
          schoolId: payment.schoolId,
          actorUserId: null,
          action: input.kind === "CHARGEBACK" ? "FEE_PAYMENT_CHARGED_BACK" : "FEE_PAYMENT_REFUNDED",
          entityType: "FeePayment",
          entityId: payment.id,
          metadata: {
            reference: payment.reference,
            reversedNaira: reversed,
            reversedKobo,
            // Set when the provider reported more than was left to reverse.
            requestedKobo: input.amountKobo,
            capped: reversedKobo < input.amountKobo,
            full,
            refundId: refund.id,
            kind: input.kind,
          },
        },
      });
      return { outcome: "reversed" as const };
    });
  } catch (error) {
    // Two concurrent deliveries of the same provider event: the unique
    // providerEventId index refuses the second refund document. That is a
    // replay, not a failure — the winner already reversed the money once.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002" &&
      String(error.meta?.target ?? "").includes("providerEventId")
    ) {
      return { outcome: "replay" as const };
    }
    throw error;
  }
}

/**
 * ── Payment intents already in flight on an invoice ────────────────────────
 *
 * The parent intent route capped a new checkout at the invoice's balance but
 * ignored checkouts already open against it. Two tabs (or two guardians)
 * could each start a full-balance checkout, both be charged, and the second
 * charge then had nowhere to post. A new intent is now limited to what the
 * invoice owes MINUS what is already in flight.
 *
 * "In flight" expires, so an abandoned checkout cannot lock a family out:
 *
 *   • a PAYSTACK attempt blocks for 15 minutes — long enough for a card or a
 *     pay-with-transfer checkout to finish, short enough that a parent who
 *     closed the window can simply try again after a break;
 *   • a BANK_TRANSFER attempt (the parent says they have paid; the bursar has
 *     not reviewed it yet) blocks for 3 days, after which the parent may pay
 *     another way rather than wait on the bursary for ever.
 *
 * If an expired attempt does complete late, the charge is not lost: it is
 * held for review (see holdGatewayPaymentForReview) or stays on the
 * transfer queue.
 */
export const PAYSTACK_INTENT_HOLD_MS = 15 * 60 * 1000;
export const BANK_TRANSFER_INTENT_HOLD_MS = 3 * 24 * 60 * 60 * 1000;

export type InFlightIntents = {
  /** Whole naira of unexpired PENDING attempts on the invoice. */
  totalNaira: number;
  /** When the earliest of them stops counting — the "try again after" time. */
  freesAt: Date | null;
};

export async function inFlightPaymentIntents(
  client: Pick<Prisma.TransactionClient, "feePaymentAttempt">,
  input: {
    schoolId: string;
    invoiceId: string;
    /** The caller's own attempt (same idempotency key) never blocks itself. */
    excludeReference?: string | null;
    now?: Date;
  },
): Promise<InFlightIntents> {
  const now = input.now ?? new Date();
  const pending = await client.feePaymentAttempt.findMany({
    where: {
      schoolId: input.schoolId,
      invoiceId: input.invoiceId,
      status: PaymentStatus.PENDING,
      // The longest hold bounds the read; the per-provider window is applied below.
      updatedAt: { gt: new Date(now.getTime() - BANK_TRANSFER_INTENT_HOLD_MS) },
    },
    select: { amount: true, provider: true, reference: true, updatedAt: true },
  });

  let totalNaira = 0;
  let freesAt: Date | null = null;
  for (const attempt of pending ?? []) {
    if (input.excludeReference && attempt.reference === input.excludeReference) continue;
    const holdMs =
      attempt.provider === PaymentProvider.BANK_TRANSFER
        ? BANK_TRANSFER_INTENT_HOLD_MS
        : PAYSTACK_INTENT_HOLD_MS;
    const expires = new Date(attempt.updatedAt.getTime() + holdMs);
    if (expires <= now) continue;
    totalNaira += attempt.amount;
    if (!freesAt || expires < freesAt) freesAt = expires;
  }
  return { totalNaira, freesAt };
}
