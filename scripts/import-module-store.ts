/**
 * One-off importer: data/<schoolId>/<module>.json  →  Postgres.
 *
 * Clinic, library and inventory records used to be JSON files written by the
 * (removed) lib/module-store.ts under `$FAMEX_DATA_DIR` or `./data`. Migration
 * 20261210090000 created real tables for them; this loads whatever files
 * still exist into those tables.
 *
 *   npx tsx scripts/import-module-store.ts [--dry-run] [--dir <path>]
 *
 * ── READ THIS BEFORE DEPLOYING ─────────────────────────────────────────────
 * The files live INSIDE the running app container (no volume was ever
 * mounted). Replacing the container destroys them. Copy them out first:
 *
 *   docker compose cp app:/app/data ./module-data-backup
 *
 * then, after the new image is up and migrated, from a checkout of this
 * repo (the production image does not ship tsx) with DATABASE_URL pointing
 * at the production database:
 *
 *   npx tsx scripts/import-module-store.ts --dry-run --dir ./module-data-backup
 *   npx tsx scripts/import-module-store.ts --dir ./module-data-backup
 *
 * ── Guarantees ─────────────────────────────────────────────────────────────
 *  • Idempotent: every row keeps its original id and is inserted with
 *    ON CONFLICT DO NOTHING, so a second run inserts nothing.
 *  • Safe with no files: a missing directory or an empty one exits 0.
 *  • Never deletes or rewrites the JSON files, and never updates a row that
 *    already exists in the database (the database wins once it has the row).
 *  • Loud: a file that is not valid JSON, a directory that is not a school in
 *    this database, a row that does not fit the table, or a loan/movement
 *    whose book/asset is missing is REPORTED and the run exits 2 — the old
 *    store read all of these as "no records".
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

type Envelope = {
  id?: unknown;
  schoolId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  data?: Record<string, unknown>;
};

type Counts = { found: number; inserted: number; alreadyPresent: number; skipped: number };

const problems: string[] = [];

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : null;
}

const DRY_RUN = process.argv.includes("--dry-run");
const DATA_DIR = path.resolve(
  argValue("--dir") ?? process.env.FAMEX_DATA_DIR ?? path.join(process.cwd(), "data"),
);

function text(value: unknown, max?: number): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  if (!out) return null;
  return max ? out.slice(0, max) : out;
}

function date(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function int(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : fallback;
}

/** Read one module file. `null` = no such file; throws on unreadable JSON. */
async function readModule(schoolDir: string, module: string): Promise<Envelope[] | null> {
  const file = path.join(schoolDir, `${module}.json`);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    problems.push(`${file}: not valid JSON — NOT imported. Repair the file by hand and re-run.`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    problems.push(`${file}: expected a JSON array — NOT imported.`);
    return [];
  }
  return parsed as Envelope[];
}

/** Shared envelope → the id/timestamps every table carries. Null = unusable row. */
function base(row: Envelope, schoolId: string, where: string) {
  const id = text(row.id);
  if (!id || !row.data || typeof row.data !== "object") {
    problems.push(`${where}: a record has no id or no data — skipped.`);
    return null;
  }
  const createdAt = date(row.createdAt) ?? new Date();
  return { id, schoolId, createdAt, updatedAt: date(row.updatedAt) ?? createdAt };
}

async function insert<T extends { id: string }>(
  label: string,
  rows: T[],
  found: number,
  existing: (ids: string[]) => Promise<Array<{ id: string }>>,
  createMany: (data: T[]) => Promise<{ count: number }>,
): Promise<Counts> {
  const present = new Set((await existing(rows.map((row) => row.id))).map((row) => row.id));
  const fresh = rows.filter((row) => !present.has(row.id));
  const inserted = DRY_RUN || fresh.length === 0 ? 0 : (await createMany(fresh)).count;
  const counts = {
    found,
    inserted: DRY_RUN ? fresh.length : inserted,
    alreadyPresent: present.size,
    skipped: found - rows.length,
  };
  console.log(
    `  ${label.padEnd(20)} found ${counts.found}, ${DRY_RUN ? "would insert" : "inserted"} ${counts.inserted}, already present ${counts.alreadyPresent}, skipped ${counts.skipped}`,
  );
  return counts;
}

async function importSchool(schoolId: string, schoolDir: string) {
  console.log(`\nSchool ${schoolId}`);

  // ── Clinic ───────────────────────────────────────────────────────────────
  const visits = await readModule(schoolDir, "clinic_visits");
  if (visits) {
    const rows = visits.flatMap((row) => {
      const head = base(row, schoolId, "clinic_visits");
      const d = row.data ?? {};
      if (!head) return [];
      const complaints = text(d.complaints);
      const personId = text(d.personId);
      if (!complaints || !personId) {
        problems.push(`clinic_visits ${head.id}: no complaints/person — skipped.`);
        return [];
      }
      let presentedAt = date(d.presentedAt);
      if (!presentedAt) {
        problems.push(
          `clinic_visits ${head.id}: presentedAt "${String(d.presentedAt)}" is not a date — imported with the record's creation time instead.`,
        );
        presentedAt = head.createdAt;
      }
      return [
        {
          ...head,
          personType: d.personType === "STAFF" ? "STAFF" : "STUDENT",
          personId,
          personName: text(d.personName) ?? personId,
          presentedAt,
          complaints,
          treatment: text(d.treatment),
          medicationGiven: text(d.medicationGiven),
          referredOut: d.referredOut === true,
          parentNotified: d.parentNotified === true,
          notes: text(d.notes),
          alertUpdated: text(d.alertUpdated),
        },
      ];
    });
    await insert(
      "clinic visits",
      rows,
      visits.length,
      (ids) => prisma.clinicVisit.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.clinicVisit.createMany({ data, skipDuplicates: true }),
    );
  }

  const alerts = await readModule(schoolDir, "clinic_alerts");
  if (alerts) {
    const rows = alerts.flatMap((row) => {
      const head = base(row, schoolId, "clinic_alerts");
      const d = row.data ?? {};
      if (!head) return [];
      const condition = text(d.condition);
      const personId = text(d.personId);
      if (!condition || !personId) {
        problems.push(`clinic_alerts ${head.id}: no condition/person — skipped.`);
        return [];
      }
      return [
        {
          ...head,
          personType: d.personType === "STAFF" ? "STAFF" : "STUDENT",
          personId,
          personName: text(d.personName) ?? personId,
          condition,
          notes: text(d.notes),
        },
      ];
    });
    await insert(
      "medical alerts",
      rows,
      alerts.length,
      (ids) => prisma.medicalAlert.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.medicalAlert.createMany({ data, skipDuplicates: true }),
    );
  }

  // ── Library (books before the loans that reference them) ─────────────────
  const books = await readModule(schoolDir, "library_books");
  if (books) {
    const rows = books.flatMap((row) => {
      const head = base(row, schoolId, "library_books");
      const d = row.data ?? {};
      if (!head) return [];
      const title = text(d.title);
      if (!title) {
        problems.push(`library_books ${head.id}: no title — skipped.`);
        return [];
      }
      return [
        {
          ...head,
          title,
          author: text(d.author) ?? "Unknown",
          isbn: text(d.isbn),
          category: text(d.category),
          copiesTotal: int(d.copiesTotal, 1),
          shelfLocation: text(d.shelfLocation),
        },
      ];
    });
    await insert(
      "library books",
      rows,
      books.length,
      (ids) => prisma.libraryBook.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.libraryBook.createMany({ data, skipDuplicates: true }),
    );
  }

  const loans = await readModule(schoolDir, "library_loans");
  if (loans) {
    // In a dry run the books above were not inserted, so count the file's own
    // books as known too — otherwise every loan would be reported as orphaned.
    const knownBooks = new Set([
      ...(
        await prisma.libraryBook.findMany({ where: { schoolId }, select: { id: true } })
      ).map((book) => book.id),
      ...(DRY_RUN ? (books ?? []).map((book) => text(book.id) ?? "") : []),
    ]);
    const rows = loans.flatMap((row) => {
      const head = base(row, schoolId, "library_loans");
      const d = row.data ?? {};
      if (!head) return [];
      const bookId = text(d.bookId);
      if (!bookId || !knownBooks.has(bookId)) {
        problems.push(
          `library_loans ${head.id}: book ${String(d.bookId)} is not in the catalogue — loan to ${String(d.borrowerName)} NOT imported.`,
        );
        return [];
      }
      let dueDate = date(d.dueDate);
      if (!dueDate) {
        problems.push(
          `library_loans ${head.id}: dueDate "${String(d.dueDate)}" is not a date — imported as due on the loan date.`,
        );
        dueDate = head.createdAt;
      }
      return [
        {
          ...head,
          bookId,
          borrowerType: d.borrowerType === "STAFF" ? "STAFF" : "STUDENT",
          borrowerId: text(d.borrowerId) ?? "unknown",
          borrowerName: text(d.borrowerName) ?? "Unknown",
          dueDate,
          returnedAt: date(d.returnedAt),
        },
      ];
    });
    await insert(
      "library loans",
      rows,
      loans.length,
      (ids) => prisma.libraryLoan.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.libraryLoan.createMany({ data, skipDuplicates: true }),
    );
  }

  // ── Inventory (assets before the movements that reference them) ──────────
  const assets = await readModule(schoolDir, "inventory_assets");
  if (assets) {
    const conditions = new Set(["GOOD", "FAIR", "DAMAGED", "DISPOSED"]);
    const rows = assets.flatMap((row) => {
      const head = base(row, schoolId, "inventory_assets");
      const d = row.data ?? {};
      if (!head) return [];
      const name = text(d.name);
      if (!name) {
        problems.push(`inventory_assets ${head.id}: no name — skipped.`);
        return [];
      }
      return [
        {
          ...head,
          name,
          category: text(d.category),
          code: text(d.code),
          location: text(d.location),
          assignedTo: text(d.assignedTo),
          condition: conditions.has(String(d.condition)) ? String(d.condition) : "GOOD",
          purchaseDate: text(d.purchaseDate),
          valueNaira: int(d.valueNaira, 0),
          notes: text(d.notes),
        },
      ];
    });
    await insert(
      "inventory assets",
      rows,
      assets.length,
      (ids) =>
        prisma.inventoryAsset.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.inventoryAsset.createMany({ data, skipDuplicates: true }),
    );
  }

  const movements = await readModule(schoolDir, "inventory_movements");
  if (movements) {
    const actions = new Set(["ASSIGN", "RETURN", "REPAIR", "DISPOSE", "AUDIT"]);
    const knownAssets = new Set([
      ...(
        await prisma.inventoryAsset.findMany({ where: { schoolId }, select: { id: true } })
      ).map((asset) => asset.id),
      ...(DRY_RUN ? (assets ?? []).map((asset) => text(asset.id) ?? "") : []),
    ]);
    const rows = movements.flatMap((row) => {
      const head = base(row, schoolId, "inventory_movements");
      const d = row.data ?? {};
      if (!head) return [];
      const assetId = text(d.assetId);
      if (!assetId || !knownAssets.has(assetId) || !actions.has(String(d.action))) {
        problems.push(
          `inventory_movements ${head.id}: asset ${String(d.assetId)} / action ${String(d.action)} cannot be matched — NOT imported.`,
        );
        return [];
      }
      return [
        {
          ...head,
          assetId,
          action: String(d.action),
          note: text(d.note),
          actorName: text(d.actorName) ?? "Unknown",
        },
      ];
    });
    await insert(
      "inventory movements",
      rows,
      movements.length,
      (ids) =>
        prisma.inventoryMovement.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      (data) => prisma.inventoryMovement.createMany({ data, skipDuplicates: true }),
    );
  }
}

async function main() {
  console.log(`Module-store import${DRY_RUN ? " (dry run — nothing is written)" : ""}`);
  console.log(`Reading ${DATA_DIR}`);

  let entries: string[];
  try {
    entries = await fs.readdir(DATA_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.log("No data directory — nothing to import.");
      return;
    }
    throw error;
  }

  let schools = 0;
  for (const entry of entries.sort()) {
    const schoolDir = path.join(DATA_DIR, entry);
    if (!(await fs.stat(schoolDir)).isDirectory()) continue;
    const files = (await fs.readdir(schoolDir)).filter((name) => name.endsWith(".json"));
    if (files.length === 0) continue;
    const school = await prisma.school.findUnique({ where: { id: entry }, select: { id: true } });
    if (!school) {
      problems.push(
        `${schoolDir}: no School with id "${entry}" in this database — ${files.length} file(s) NOT imported. (Wrong DATABASE_URL, or data from another install?)`,
      );
      continue;
    }
    schools += 1;
    await importSchool(school.id, schoolDir);
  }

  if (schools === 0 && problems.length === 0) {
    console.log("No module files found — nothing to import.");
  }

  if (problems.length > 0) {
    console.error(`\n${problems.length} problem(s) need a human:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      DRY_RUN
        ? "\nDry run: nothing was written. The rows not listed above would be imported."
        : "\nEverything not listed above was imported. The JSON files were not modified; fix the cause and re-run (rows already imported are skipped).",
    );
    process.exitCode = 2;
    return;
  }
  console.log(
    `\nDone${DRY_RUN ? " (dry run)" : ""}. The JSON files were left in place — archive them once you have checked the screens.`,
  );
}

main()
  .catch((error) => {
    console.error("Import failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
