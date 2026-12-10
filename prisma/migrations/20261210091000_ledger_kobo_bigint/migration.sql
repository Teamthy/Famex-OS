-- Ledger and settlement kobo columns: INT4 -> BIGINT.
--
-- LedgerLine.amount is signed kobo. INT4 tops out at 2,147,483,647 kobo =
-- NGN 21,474,836.47, so ANY single leg above about 21.4 million naira was
-- refused by the database: a term's fee-income accrual posted as one journal,
-- a payroll run, a building payment, or a gateway payout batch. The posting
-- rolled back and took the document with it (Rule 10), so the money could not
-- be recorded at all. GatewaySettlement stores the payout in kobo and had the
-- same ceiling.
--
-- The whole-naira document columns (FeeInvoice, FeePayment, FeeCredit,
-- FeeRefund, FeeDiscount, Expense, Budget, instalments) stay INT4: one row
-- holds up to NGN 2.147bn, and their sums are computed in SQL as BIGINT and
-- read through Prisma as a JS number (verified past INT4 on Postgres 16).
--
-- LOCKING - read before running on a large database: INT4 -> BIGINT rewrites
-- the table and its indexes under an ACCESS EXCLUSIVE lock; this cannot be
-- avoided for a type widening. It is proportional to row count: a single
-- school's ledger (tens of thousands of lines) rewrites in well under a
-- second. Postings block for that moment and then proceed; nothing fails.
-- No data is changed: every INT4 value is representable as BIGINT.
--
-- The balance trigger (eduos_ledger_journal_balanced) already sums into a
-- bigint variable, so it needs no change.
--
-- Forward-only. Rollback is only possible while every value still fits INT4:
--   ALTER TABLE "LedgerLine" ALTER COLUMN "amount" SET DATA TYPE INTEGER; (etc.)

ALTER TABLE "LedgerLine" ALTER COLUMN "amount" SET DATA TYPE BIGINT;

ALTER TABLE "GatewaySettlement" ALTER COLUMN "grossKobo" SET DATA TYPE BIGINT,
ALTER COLUMN "chargesKobo" SET DATA TYPE BIGINT,
ALTER COLUMN "netKobo" SET DATA TYPE BIGINT,
ALTER COLUMN "matchedKobo" SET DATA TYPE BIGINT;
