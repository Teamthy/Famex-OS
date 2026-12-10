-- FeeRefund.koboRemainder: keep a provider reversal exact.
--
-- Fee documents are whole naira, but Paystack reports a refund or chargeback
-- in kobo. The webhook floored kobo to naira, so:
--   * a reversal below NGN 1 became "0 naira", which the service refused with
--     an exception; the webhook answered 500 and Paystack re-delivered it
--     until it gave up;
--   * a reversal of NGN 1,500.50 was booked as NGN 1,500.00 and the ledger's
--     bank balance was 50 kobo away from the bank's, for ever.
-- The document now carries the sub-naira part (0-99) beside amountNaira; the
-- exact amount is amountNaira * 100 + koboRemainder and that is what the
-- refund journal posts.
--
-- Safe online: ADD COLUMN with a constant default is a catalogue-only change
-- on PostgreSQL 11+ (no table rewrite); existing refunds read 0, which is
-- exactly what they were. The CHECK is validated against existing rows, all
-- of which are 0.
--
-- Forward-only. Rollback: ALTER TABLE "FeeRefund" DROP COLUMN "koboRemainder";
-- (loses the sub-naira part of any provider reversal recorded since).

ALTER TABLE "FeeRefund" ADD COLUMN "koboRemainder" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "FeeRefund" ADD CONSTRAINT "FeeRefund_koboRemainder_range"
  CHECK ("koboRemainder" >= 0 AND "koboRemainder" <= 99);
