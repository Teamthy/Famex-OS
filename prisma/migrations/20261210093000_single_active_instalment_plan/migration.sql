-- At most one ACTIVE instalment plan per invoice, enforced by the database.
--
-- createInstalmentPlan checked "is there an active plan?" and then inserted,
-- in a READ COMMITTED transaction: two bursars (or one double-click) could
-- both pass the check and both insert. The schedule projection then reads
-- whichever plan it finds first, and reminders go out against both.
--
-- 1. Repair first, so the index can be built on a database where the race
--    already happened: for each invoice with several ACTIVE plans the NEWEST
--    stays active and the older ones are CANCELLED with the reason recorded.
--    Nothing is deleted; on a database without duplicates this updates 0 rows.
-- 2. A partial unique index on (invoiceId) WHERE status = 'ACTIVE'. Prisma's
--    schema language cannot express a partial index, so it lives here only;
--    lib/fee-instalments.ts turns the violation into the existing "already
--    has an active instalment plan" message.
--
-- Locking: CREATE UNIQUE INDEX (non-concurrent, because Prisma runs a
-- migration inside a transaction) blocks writes to "FeeInstalmentPlan" while
-- it builds. The table holds a handful of rows per term; this is immediate.
--
-- Forward-only. Rollback: DROP INDEX "FeeInstalmentPlan_one_active_per_invoice";

UPDATE "FeeInstalmentPlan" AS older
SET "status" = 'CANCELLED',
    "cancelledAt" = CURRENT_TIMESTAMP,
    "cancelReason" = 'Superseded by a newer active plan on the same invoice (duplicate removed by migration 20261210093000).',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE older."status" = 'ACTIVE'
  AND EXISTS (
    SELECT 1
    FROM "FeeInstalmentPlan" AS newer
    WHERE newer."invoiceId" = older."invoiceId"
      AND newer."status" = 'ACTIVE'
      AND (newer."createdAt", newer."id") > (older."createdAt", older."id")
  );

CREATE UNIQUE INDEX "FeeInstalmentPlan_one_active_per_invoice"
ON "FeeInstalmentPlan"("invoiceId")
WHERE "status" = 'ACTIVE';
