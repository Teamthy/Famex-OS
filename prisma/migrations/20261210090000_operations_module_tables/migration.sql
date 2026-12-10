-- Clinic, library and inventory records move out of JSON files and into
-- Postgres.
--
-- lib/module-store.ts kept these six collections as
-- ./data/<schoolId>/<module>.json inside the container: no volume mounted, so
-- a redeploy emptied them; not in pg_dump, so no backup held them; a parse
-- error was read as "no records" and the next write replaced the file; and
-- every writer shared one "<file>.tmp" name, so two concurrent writes lost one.
-- Sick-bay visits and medical alerts are the records a school is least able
-- to lose.
--
-- Additive only: six new tables, nothing existing is altered, so this is safe
-- to run online on a populated database (CREATE TABLE takes no lock on any
-- existing table beyond the brief FK reference lock on "School").
--
-- Existing data: run `npx tsx scripts/import-module-store.ts` once after this
-- migration to load any surviving data/*.json. It keeps the original ids and
-- skips rows already present, so it is safe to re-run and a no-op when there
-- are no files.
--
-- Forward-only. Rollback: DROP TABLE the six tables (children first:
-- "LibraryLoan", "InventoryMovement").

CREATE TABLE "ClinicVisit" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "personType" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "personName" TEXT NOT NULL,
    "presentedAt" TIMESTAMP(3) NOT NULL,
    "complaints" TEXT NOT NULL,
    "treatment" TEXT,
    "medicationGiven" TEXT,
    "referredOut" BOOLEAN NOT NULL DEFAULT false,
    "parentNotified" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "alertUpdated" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicVisit_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MedicalAlert" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "personType" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "personName" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MedicalAlert_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LibraryBook" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "isbn" TEXT,
    "category" TEXT,
    "copiesTotal" INTEGER NOT NULL DEFAULT 1,
    "shelfLocation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LibraryBook_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LibraryLoan" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "bookId" TEXT NOT NULL,
    "borrowerType" TEXT NOT NULL,
    "borrowerId" TEXT NOT NULL,
    "borrowerName" TEXT NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "returnedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LibraryLoan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InventoryAsset" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "code" TEXT,
    "location" TEXT,
    "assignedTo" TEXT,
    "condition" TEXT NOT NULL DEFAULT 'GOOD',
    "purchaseDate" TEXT,
    "valueNaira" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InventoryAsset_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InventoryMovement" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "note" TEXT,
    "actorName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InventoryMovement_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ClinicVisit_schoolId_presentedAt_idx" ON "ClinicVisit"("schoolId", "presentedAt");

CREATE INDEX "ClinicVisit_schoolId_personId_idx" ON "ClinicVisit"("schoolId", "personId");

CREATE INDEX "MedicalAlert_schoolId_personId_idx" ON "MedicalAlert"("schoolId", "personId");

CREATE INDEX "LibraryBook_schoolId_title_idx" ON "LibraryBook"("schoolId", "title");

CREATE INDEX "LibraryLoan_schoolId_returnedAt_idx" ON "LibraryLoan"("schoolId", "returnedAt");

CREATE INDEX "LibraryLoan_bookId_idx" ON "LibraryLoan"("bookId");

CREATE INDEX "InventoryAsset_schoolId_condition_idx" ON "InventoryAsset"("schoolId", "condition");

CREATE INDEX "InventoryMovement_schoolId_createdAt_idx" ON "InventoryMovement"("schoolId", "createdAt");

CREATE INDEX "InventoryMovement_assetId_idx" ON "InventoryMovement"("assetId");

ALTER TABLE "ClinicVisit" ADD CONSTRAINT "ClinicVisit_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MedicalAlert" ADD CONSTRAINT "MedicalAlert_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LibraryBook" ADD CONSTRAINT "LibraryBook_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LibraryLoan" ADD CONSTRAINT "LibraryLoan_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LibraryLoan" ADD CONSTRAINT "LibraryLoan_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "LibraryBook"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "InventoryAsset" ADD CONSTRAINT "InventoryAsset_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "InventoryAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Tenant isolation, like every other schoolId-bearing table (the RLS coverage
-- guard fails the build on a table that carries schoolId without a policy).
SELECT eduos_apply_tenant_rls('ClinicVisit');
SELECT eduos_apply_tenant_rls('MedicalAlert');
SELECT eduos_apply_tenant_rls('LibraryBook');
SELECT eduos_apply_tenant_rls('LibraryLoan');
SELECT eduos_apply_tenant_rls('InventoryAsset');
SELECT eduos_apply_tenant_rls('InventoryMovement');
