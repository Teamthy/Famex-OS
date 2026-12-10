-- Financial and academic history must not vanish because a parent row was
-- deleted by hand.
--
-- Until now one `DELETE FROM "StudentProfile" WHERE id = ...` (a psql session,
-- an admin tool, a well-meant cleanup script) silently removed that pupil's
-- invoices, payments, credits, compiled results, report cards and exam
-- attempts; deleting an invoice removed its payments, refunds and discounts;
-- deleting a journal removed its legs; deleting a class or a teacher removed
-- registers, gradebooks and exams; deleting a session removed every enrolment
-- and promotion record in it. The application never does any of this (people
-- and classes are deactivated, money is reversed by counter-entry, Rule 9) -
-- so the cascades protected nothing and only made an accident unrecoverable.
--
-- 1. The 24 foreign keys below change from ON DELETE CASCADE to RESTRICT.
--    The delete is now refused while history exists; nothing else changes.
-- 2. LedgerJournal and LedgerLine get a delete/truncate-blocking trigger.
--    The ledger is append-only; a correction is a counter-entry.
--
-- What is deliberately NOT changed: the "School" -> everything cascades. This
-- is a single-school install, there is no code path that deletes the school,
-- and with the edges below restricted a school delete is now refused as well
-- (RESTRICT is checked immediately, before sibling cascades run) - which is
-- the right answer for the one row that owns all the data.
--
-- No data is modified. Each FK is dropped and re-added in this one
-- transaction, so there is no window without the constraint. Re-adding
-- validates the child table (a scan under SHARE ROW EXCLUSIVE on both
-- tables: reads continue, writes to those tables wait). At one school's
-- volume this is milliseconds per table; it cannot fail, because the same
-- rows satisfied the same key a moment earlier.
--
-- Deliberate escape hatch (test tear-down, a supervised data repair):
--   BEGIN; SET LOCAL app.allow_ledger_delete = 'on'; DELETE ...; COMMIT;
-- It is per-transaction, never a role or database default.
--
-- Forward-only. Rollback: re-create each key with ON DELETE CASCADE and
--   DROP TRIGGER "LedgerLine_no_delete" ON "LedgerLine"; (and the other three)
--   DROP FUNCTION eduos_ledger_block_delete();

-- 1. Foreign keys: CASCADE -> RESTRICT.
ALTER TABLE "AttendanceSession" DROP CONSTRAINT "AttendanceSession_classId_fkey";

ALTER TABLE "AttendanceSession" DROP CONSTRAINT "AttendanceSession_teacherProfileId_fkey";

ALTER TABLE "ClassTermResult" DROP CONSTRAINT "ClassTermResult_classId_fkey";

ALTER TABLE "Exam" DROP CONSTRAINT "Exam_classId_fkey";

ALTER TABLE "Exam" DROP CONSTRAINT "Exam_teacherProfileId_fkey";

ALTER TABLE "ExamAttempt" DROP CONSTRAINT "ExamAttempt_studentProfileId_fkey";

ALTER TABLE "FeeCredit" DROP CONSTRAINT "FeeCredit_studentProfileId_fkey";

ALTER TABLE "FeeDiscount" DROP CONSTRAINT "FeeDiscount_invoiceId_fkey";

ALTER TABLE "FeeInstalmentPlan" DROP CONSTRAINT "FeeInstalmentPlan_invoiceId_fkey";

ALTER TABLE "FeeInvoice" DROP CONSTRAINT "FeeInvoice_studentProfileId_fkey";

ALTER TABLE "FeePayment" DROP CONSTRAINT "FeePayment_invoiceId_fkey";

ALTER TABLE "FeePayment" DROP CONSTRAINT "FeePayment_studentProfileId_fkey";

ALTER TABLE "FeePaymentAttempt" DROP CONSTRAINT "FeePaymentAttempt_invoiceId_fkey";

ALTER TABLE "FeePaymentAttempt" DROP CONSTRAINT "FeePaymentAttempt_studentProfileId_fkey";

ALTER TABLE "FeeRefund" DROP CONSTRAINT "FeeRefund_invoiceId_fkey";

ALTER TABLE "LedgerLine" DROP CONSTRAINT "LedgerLine_journalId_fkey";

ALTER TABLE "PromotionRecord" DROP CONSTRAINT "PromotionRecord_fromSessionId_fkey";

ALTER TABLE "PromotionRecord" DROP CONSTRAINT "PromotionRecord_studentProfileId_fkey";

ALTER TABLE "ReportCard" DROP CONSTRAINT "ReportCard_studentProfileId_fkey";

ALTER TABLE "StudentEnrolment" DROP CONSTRAINT "StudentEnrolment_sessionId_fkey";

ALTER TABLE "StudentEnrolment" DROP CONSTRAINT "StudentEnrolment_studentProfileId_fkey";

ALTER TABLE "SubjectGradebook" DROP CONSTRAINT "SubjectGradebook_classId_fkey";

ALTER TABLE "SubjectGradebook" DROP CONSTRAINT "SubjectGradebook_teacherProfileId_fkey";

ALTER TABLE "TermResult" DROP CONSTRAINT "TermResult_studentProfileId_fkey";

ALTER TABLE "AttendanceSession" ADD CONSTRAINT "AttendanceSession_classId_fkey" FOREIGN KEY ("classId") REFERENCES "SchoolClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AttendanceSession" ADD CONSTRAINT "AttendanceSession_teacherProfileId_fkey" FOREIGN KEY ("teacherProfileId") REFERENCES "TeacherProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeInvoice" ADD CONSTRAINT "FeeInvoice_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeePayment" ADD CONSTRAINT "FeePayment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "FeeInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeePayment" ADD CONSTRAINT "FeePayment_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeePaymentAttempt" ADD CONSTRAINT "FeePaymentAttempt_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "FeeInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeePaymentAttempt" ADD CONSTRAINT "FeePaymentAttempt_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LedgerLine" ADD CONSTRAINT "LedgerLine_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeDiscount" ADD CONSTRAINT "FeeDiscount_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "FeeInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeRefund" ADD CONSTRAINT "FeeRefund_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "FeeInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeCredit" ADD CONSTRAINT "FeeCredit_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ReportCard" ADD CONSTRAINT "ReportCard_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SubjectGradebook" ADD CONSTRAINT "SubjectGradebook_classId_fkey" FOREIGN KEY ("classId") REFERENCES "SchoolClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SubjectGradebook" ADD CONSTRAINT "SubjectGradebook_teacherProfileId_fkey" FOREIGN KEY ("teacherProfileId") REFERENCES "TeacherProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Exam" ADD CONSTRAINT "Exam_classId_fkey" FOREIGN KEY ("classId") REFERENCES "SchoolClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Exam" ADD CONSTRAINT "Exam_teacherProfileId_fkey" FOREIGN KEY ("teacherProfileId") REFERENCES "TeacherProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ExamAttempt" ADD CONSTRAINT "ExamAttempt_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TermResult" ADD CONSTRAINT "TermResult_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ClassTermResult" ADD CONSTRAINT "ClassTermResult_classId_fkey" FOREIGN KEY ("classId") REFERENCES "SchoolClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PromotionRecord" ADD CONSTRAINT "PromotionRecord_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PromotionRecord" ADD CONSTRAINT "PromotionRecord_fromSessionId_fkey" FOREIGN KEY ("fromSessionId") REFERENCES "AcademicSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "StudentEnrolment" ADD CONSTRAINT "StudentEnrolment_studentProfileId_fkey" FOREIGN KEY ("studentProfileId") REFERENCES "StudentProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "StudentEnrolment" ADD CONSTRAINT "StudentEnrolment_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AcademicSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeInstalmentPlan" ADD CONSTRAINT "FeeInstalmentPlan_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "FeeInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. The ledger is append-only, in the database.
CREATE OR REPLACE FUNCTION eduos_ledger_block_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF current_setting('app.allow_ledger_delete', true) = 'on' THEN
    IF TG_OP = 'TRUNCATE' THEN
      RETURN NULL;
    END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ledger table % is append-only: correct a posting with a counter-entry, never a % (set app.allow_ledger_delete = on inside a transaction for a supervised repair)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$;

CREATE TRIGGER "LedgerLine_no_delete"
BEFORE DELETE ON "LedgerLine"
FOR EACH ROW EXECUTE FUNCTION eduos_ledger_block_delete();

CREATE TRIGGER "LedgerLine_no_truncate"
BEFORE TRUNCATE ON "LedgerLine"
FOR EACH STATEMENT EXECUTE FUNCTION eduos_ledger_block_delete();

CREATE TRIGGER "LedgerJournal_no_delete"
BEFORE DELETE ON "LedgerJournal"
FOR EACH ROW EXECUTE FUNCTION eduos_ledger_block_delete();

CREATE TRIGGER "LedgerJournal_no_truncate"
BEFORE TRUNCATE ON "LedgerJournal"
FOR EACH STATEMENT EXECUTE FUNCTION eduos_ledger_block_delete();
