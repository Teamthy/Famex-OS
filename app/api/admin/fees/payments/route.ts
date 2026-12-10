import { FeePaymentMethod, FeePaymentStatus, PaymentStatus } from "@prisma/client";
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { FINANCE_ADMIN_ROLES, getAdminFinanceContext, generateUniqueReceiptNumber } from "@/lib/finance";
import {
  completeReservedIdempotency,
  idempotencyRequestHash,
  releaseReservedIdempotency,
  requestMethodForIdempotency,
  requestPathForIdempotency,
  reserveIdempotency,
} from "@/lib/idempotency";
import {
  completeOfflineReviewPayment,
  postCompletedFeePayment,
  rejectOfflineReviewPayment,
} from "@/lib/fee-payment-service";
import { getClientIp } from "@/lib/requests";
import { requireModule } from "@/lib/module-guard";
import { isOfflineReplay } from "@/lib/fee-guard";
import { cashReferenceProblem } from "@/lib/payment-reference";

export const runtime = "nodejs";

const cashSchema = z.object({
  action: z.literal("RECORD_CASH"),
  invoiceId: z.string().min(1),
  amount: z.number().int().positive(),
  carryExcessAsCredit: z.boolean().optional(),
  // B-16: cash references were arbitrary free text — a bursar (or a crafted
  // request) could type a gateway-looking reference and muddy reconciliation
  // between Paystack receipts and cash. Rules live in lib/payment-reference.ts.
  reference: z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      const problem = cashReferenceProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    })
    .optional(),
  note: z.string().trim().max(500).optional(),
});

const reviewSchema = z.object({
  action: z.enum(["APPROVE_TRANSFER", "REJECT_TRANSFER"]),
  attemptId: z.string().min(1),
  note: z.string().trim().max(500).optional(),
});

/**
 * B-04: first-class decisions for offline-queued (PENDING_REVIEW) cash
 * entries. Before this the queue was a dead end — the release gate queued
 * offline money but nothing could ever settle or reject it.
 */
const offlineReviewSchema = z.object({
  action: z.enum(["APPROVE_OFFLINE_PAYMENT", "REJECT_OFFLINE_PAYMENT"]),
  paymentId: z.string().min(1),
  note: z.string().trim().max(500).optional(),
});

const CASH_SCOPE = "FEE_CASH_PAYMENT";

/**
 * Deterministic reference for an idempotent cash entry, derived from the
 * school + Idempotency-Key (never from a random value or the amount). The
 * reservation answers an ordinary retry from the stored response; this covers
 * the case it cannot — the server dying between posting and storing that
 * response. The retry then re-derives the SAME reference, and the unique
 * constraint plus the service's binding check turn it into a replay instead
 * of a second receipt. Same technique as the parent payment-intent route.
 */
function cashReference(schoolId: string, idemKey: string) {
  const digest = createHash("sha256").update(`${schoolId}:cash:${idemKey}`).digest("hex");
  return `YKC-PAY-${digest.slice(0, 16).toUpperCase()}`;
}

export async function GET() {
  const context = await getAdminFinanceContext();
  if (!context) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const moduleCheck = await requireModule("fees", FINANCE_ADMIN_ROLES);
  if (!moduleCheck.ok) return moduleCheck.response;

  const transfers = await prisma.feePaymentAttempt.findMany({
    take: 500,
    where: {
      schoolId: context.user.schoolId,
      provider: "BANK_TRANSFER",
      status: PaymentStatus.PENDING,
    },
    include: {
      invoice: { select: { invoiceNumber: true, title: true, balanceDue: true } },
      studentProfile: { select: { displayName: true, studentId: true } },
      parentProfile: { select: { displayName: true, phone: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  // B-04: the offline (fee-guard) queue rides alongside the transfer queue —
  // queued money must be visible where the bursar works, or review is fiction.
  // It is every PENDING_REVIEW payment, whatever the method: besides offline
  // cash that includes a Paystack charge the invoice could not absorb
  // (method PAYSTACK — see holdGatewayPaymentForReview), which is charged
  // money that exists nowhere else in the books until it is completed here.
  const queuedOffline = await prisma.feePayment.findMany({
    take: 500,
    where: {
      schoolId: context.user.schoolId,
      status: FeePaymentStatus.PENDING_REVIEW,
    },
    include: {
      invoice: { select: { invoiceNumber: true, title: true, balanceDue: true } },
      studentProfile: { select: { displayName: true, studentId: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  return NextResponse.json({ transfers, queuedOffline });
}

export async function POST(request: NextRequest) {
  const context = await getAdminFinanceContext();
  if (!context) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const moduleCheck = await requireModule("fees", FINANCE_ADMIN_ROLES);
  if (!moduleCheck.ok) return moduleCheck.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const action = (body as { action?: string }).action;

  try {
    if (action === "RECORD_CASH") {
      const input = cashSchema.parse(body);

      // ── Idempotency: a double-click, a browser retry or an offline-queue
      //    replay must not post the same cash twice. The form had no key and
      //    the reference was random per request, so every retry was a brand
      //    new payment. The key is RESERVED before any side effect. ──
      const idemKey = (
        request.headers.get("idempotency-key") ?? request.headers.get("x-idempotency-key")
      )?.trim();
      if (!idemKey || idemKey.length < 16) {
        return NextResponse.json(
          { error: "An Idempotency-Key header (min. 16 chars) is required." },
          { status: 400 },
        );
      }

      const invoice = await prisma.feeInvoice.findFirst({
        where: { id: input.invoiceId, schoolId: context.user.schoolId },
      });
      if (!invoice) return NextResponse.json({ error: "Invoice not found." }, { status: 404 });

      // Reserve BEFORE the balance check: after a successful first attempt the
      // balance has dropped, and a retry must be answered from the stored
      // response rather than refused as "exceeds outstanding balance".
      const reservation = await reserveIdempotency({
        schoolId: context.user.schoolId,
        scope: CASH_SCOPE,
        key: idemKey,
        requestHash: idempotencyRequestHash({
          method: requestMethodForIdempotency(request),
          path: requestPathForIdempotency(request, "/api/admin/fees/payments"),
          actorId: context.user.id,
          scope: CASH_SCOPE,
          body: input,
        }),
      });
      if (reservation.outcome !== "reserved") {
        return NextResponse.json(reservation.body, {
          status: reservation.status,
          ...(reservation.outcome === "in-progress"
            ? { headers: { "Retry-After": String(reservation.retryAfterSeconds) } }
            : {}),
        });
      }
      const lease = {
        schoolId: context.user.schoolId,
        scope: CASH_SCOPE,
        key: idemKey,
        lockedUntil: reservation.lockedUntil,
      };
      /** Store the replayable answer, then send it. */
      const answer = async (responseBody: Record<string, unknown>, status: number) => {
        // Round-trip through JSON so the stored copy is exactly what a replay
        // will send (Dates become ISO strings).
        const stored = JSON.parse(JSON.stringify(responseBody)) as Record<string, unknown>;
        try {
          await completeReservedIdempotency(prisma, {
            ...lease,
            response: stored,
            statusCode: status,
          });
        } catch {
          // The payment is posted; only the replay record was lost (the lease
          // expired mid-request). A retry re-derives the same reference and
          // the service answers it as a replay, so this is safe to ignore.
        }
        return NextResponse.json(stored, { status });
      };

      const reference = input.reference || cashReference(context.user.schoolId, idemKey);
      try {
        if (input.amount > invoice.balanceDue) {
          await releaseReservedIdempotency(lease);
          return NextResponse.json(
            { error: "Cash amount exceeds outstanding balance." },
            { status: 409 },
          );
        }

        // Release gate (Section G): offline-entered cash NEVER auto-confirms.
        // Write a PENDING_REVIEW FeePayment instead and skip balance settling.
        if (isOfflineReplay(request)) {
          const payment = await prisma.feePayment.create({
            data: {
              schoolId: context.user.schoolId,
              invoiceId: invoice.id,
              studentProfileId: invoice.studentProfileId,
              parentProfileId: invoice.parentProfileId,
              amount: input.amount,
              receiptNumber: await generateUniqueReceiptNumber(),
              method: FeePaymentMethod.CASH,
              reference,
              status: FeePaymentStatus.PENDING_REVIEW,
              // No dedicated metadata column; stash offline markers in providerData.
              providerData: {
                recordedBy: context.user.id,
                note: input.note || null,
                offlineReplay: true,
                clientSubmittedAt: request.headers.get("x-offline-submitted-at"),
              },
            },
          });
          await prisma.auditLog.create({
            data: {
              schoolId: context.user.schoolId,
              actorUserId: context.user.id,
              action: "OFFLINE_CASH_PAYMENT_QUEUED",
              entityType: "FeePayment",
              entityId: payment.id,
              ipAddress: getClientIp(request),
              metadata: { reference, amount: input.amount, pendingReview: true },
            },
          });
          return await answer({ payment, pendingReview: true }, 202);
        }

        const result = await postCompletedFeePayment({
          schoolId: context.user.schoolId,
          invoiceId: invoice.id,
          studentProfileId: invoice.studentProfileId,
          parentProfileId: invoice.parentProfileId,
          amount: input.amount,
          method: FeePaymentMethod.CASH,
          reference,
          providerData: { recordedBy: context.user.id, note: input.note || null },
          actorUserId: context.user.id,
          allowExcessAsCredit: input.carryExcessAsCredit ?? false,
        });

        if (result.outcome === "conflict") {
          await releaseReservedIdempotency(lease);
          return NextResponse.json({ error: result.detail, code: result.code }, { status: 409 });
        }
        if (result.outcome === "held") {
          // This reference is already on the review queue (an offline entry
          // replayed online): it is still unverified, so say so.
          return await answer({ payment: result.payment, pendingReview: true }, 202);
        }

        await prisma.auditLog.create({
          data: {
            schoolId: context.user.schoolId,
            actorUserId: context.user.id,
            action: "CASH_PAYMENT_RECORDED",
            entityType: "FeePayment",
            entityId: result.payment.id,
            ipAddress: getClientIp(request),
            metadata: {
              reference,
              amount: input.amount,
              replay: result.outcome === "replay",
            },
          },
        });

        return await answer(
          { payment: result.payment, replay: result.outcome === "replay" },
          200,
        );
      } catch (error) {
        // Un-burn the key so the bursar can correct and retry at once. If the
        // payment itself did commit before the failure, the retry re-derives
        // the same reference and is answered as a replay — never posted twice.
        await releaseReservedIdempotency(lease);
        throw error;
      }
    }

    if (action === "APPROVE_OFFLINE_PAYMENT" || action === "REJECT_OFFLINE_PAYMENT") {
      const input = offlineReviewSchema.parse(body);
      const decision =
        input.action === "APPROVE_OFFLINE_PAYMENT"
          ? await completeOfflineReviewPayment({
              paymentId: input.paymentId,
              schoolId: context.user.schoolId,
              actorUserId: context.user.id,
              note: input.note,
            })
          : await rejectOfflineReviewPayment({
              paymentId: input.paymentId,
              schoolId: context.user.schoolId,
              actorUserId: context.user.id,
              note: input.note,
            });
      if (decision.outcome === "conflict") {
        return NextResponse.json({ error: decision.detail }, { status: 409 });
      }
      return NextResponse.json({
        ok: true,
        outcome: decision.outcome,
        // Set when a held gateway charge exceeded what the invoice owed.
        ...("creditExcessNaira" in decision && decision.creditExcessNaira > 0
          ? { creditExcessNaira: decision.creditExcessNaira }
          : {}),
      });
    }

    const input = reviewSchema.parse(body);
    const attempt = await prisma.feePaymentAttempt.findFirst({
      where: {
        id: input.attemptId,
        schoolId: context.user.schoolId,
        provider: "BANK_TRANSFER",
      },
    });

    if (!attempt || attempt.status !== PaymentStatus.PENDING) {
      return NextResponse.json(
        { error: "Transfer is no longer awaiting review." },
        { status: 409 },
      );
    }

    if (input.action === "REJECT_TRANSFER") {
      await prisma.feePaymentAttempt.update({
        where: { id: attempt.id },
        data: {
          status: PaymentStatus.FAILED,
          reviewedByUserId: context.user.id,
          reviewedAt: new Date(),
          transferNarration: [
            attempt.transferNarration,
            input.note ? `Review: ${input.note}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      });
      await prisma.auditLog.create({
        data: {
          schoolId: context.user.schoolId,
          actorUserId: context.user.id,
          action: "BANK_TRANSFER_REJECTED",
          entityType: "FeePaymentAttempt",
          entityId: attempt.id,
          ipAddress: getClientIp(request),
          metadata: { reference: attempt.reference, note: input.note || null },
        },
      });
      return NextResponse.json({ ok: true });
    }

    const result = await postCompletedFeePayment({
      attemptId: attempt.id,
      schoolId: attempt.schoolId,
      invoiceId: attempt.invoiceId,
      studentProfileId: attempt.studentProfileId,
      parentProfileId: attempt.parentProfileId,
      amount: attempt.amount,
      method: FeePaymentMethod.BANK_TRANSFER,
      reference: attempt.reference,
      providerData: { verifiedBy: context.user.id, note: input.note || null },
      actorUserId: context.user.id,
    });

    if (result.outcome === "conflict") {
      return NextResponse.json({ error: result.detail, code: result.code }, { status: 409 });
    }
    if (result.outcome === "held") {
      // The reference already sits on the review queue as an unverified
      // payment; approving the transfer must not report it as settled.
      return NextResponse.json(
        { error: "A payment with this reference is already queued for review. Decide it there." },
        { status: 409 },
      );
    }

    // Review stamp only lands on an attempt the service actually settled.
    await prisma.feePaymentAttempt.updateMany({
      where: { id: attempt.id, status: PaymentStatus.PAID },
      data: { reviewedByUserId: context.user.id, reviewedAt: new Date() },
    });

    await prisma.auditLog.create({
      data: {
        schoolId: context.user.schoolId,
        actorUserId: context.user.id,
        action: "BANK_TRANSFER_APPROVED",
        entityType: "FeePaymentAttempt",
        entityId: attempt.id,
        ipAddress: getClientIp(request),
        metadata: {
          reference: attempt.reference,
          amount: attempt.amount,
          paymentId: result.payment.id,
          replay: result.outcome === "replay",
        },
      },
    });

    return NextResponse.json({
      payment: result.payment,
      replay: result.outcome === "replay",
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unable to process payment." },
      { status: 400 },
    );
  }
}
